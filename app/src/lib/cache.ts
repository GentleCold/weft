// What this device keeps of its hub between runs, in IndexedDB: the hub's
// lists as last seen, and the items of the sessions that were opened here.
// With them the app shows what it knew at once and asks only for what came
// after. The cache is a convenience: where it cannot be read or written
// (a private window, a full disk) everything is asked for anew.

import { createSignal } from "solid-js";
import { PROTOCOL_VERSION, type Item } from "../proto";
import { hex } from "./bytes";
import { deviceAddress } from "./credentials";
import { cacheCipher, batches, type Cipher, type Sealed } from "./cacheCipher";
import { History, itemSize } from "./history";
import { leavePending, profileKey } from "../state/pairing";

const NAME = profileKey("weft");
const VERSION = 8;
const OUTGOING = "outgoing";
const EDITS = "edits";
/** One record: the hub's lists. */
const LISTS = "lists";
/** A session's `Kept`, by session id. */
const SESSIONS = "sessions";
/** Contiguous pages keyed by session and first position. One edit
 * rewrites at most one page, even in a very long conversation. */
const ITEMS = "items";
// Incomplete version prefixes live apart from the readable transcript.
const REPLAYS = "replays";
const ASSETS = "assets";
const SIZES = "sizes";
const REVIEWS = "reviews";
const LIFETIMES = "lifetimes";
const generations = new Map<string, Lifetime>();
const DISPOSABLE = [LISTS, SESSIONS, ITEMS, REPLAYS, ASSETS, SIZES];
let epoch = 0;
const PAGE_SIZE = 64;
// A large row is stored at [id, ord, 1], immediately after its page key
// in index order. Its version in the page binds the two records together.
type Page = (Item | number)[];
const INLINE_BYTES = 8 << 10;
/** The sessions kept: the ones opened longest ago make room. */
const SESSIONS_KEPT = 160;
const BYTES_KEPT = 768 << 20;
const ASSET_LIMIT = 1024 ** 3;
let sweep: number | undefined;

/** How far a session is kept. */
interface Kept {
  protocol: number;
  owner: string;
  id: string;
  /** The highest item version among the kept items. */
  seq: number;
  len: number;
  bytes: number;
  /** When it was last written, in ms. */
  at: number;
}

let opening: Promise<IDBDatabase> | undefined;
let retiring = false;
export const [cacheBlocked, setCacheBlocked] = createSignal(false);

function database(): Promise<IDBDatabase> {
  if (retiring) return Promise.reject(new Error("device removed"));
  if (opening) return opening;
  const pending = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(NAME, VERSION);
    request.onupgradeneeded = () => {
      const made = request.result;
      if (!made.objectStoreNames.contains(OUTGOING)) made.createObjectStore(OUTGOING, { keyPath: "key" });
      if (!made.objectStoreNames.contains(EDITS)) made.createObjectStore(EDITS);
      if (!made.objectStoreNames.contains(REVIEWS)) made.createObjectStore(REVIEWS);
      if (!made.objectStoreNames.contains(LIFETIMES)) made.createObjectStore(LIFETIMES, { keyPath: "id" });
      // Rebuild disposable stores when changing formats. Outbox and draft
      // transactions and their encrypted attachments must survive upgrades.
      for (const name of DISPOSABLE) {
        if (made.objectStoreNames.contains(name)) made.deleteObjectStore(name);
        const store = made.createObjectStore(name, name === SESSIONS ? { keyPath: "id" } : undefined);
        if (name === SIZES) store.createIndex("session", "sessions", { multiEntry: true });
      }
    };
    request.onsuccess = () => {
      setCacheBlocked(false);
      const db = request.result;
      const forget = () => { if (opening === pending) opening = undefined; };
      db.onversionchange = () => { forget(); db.close(); };
      db.onclose = forget;
      resolve(db);
    };
    // The same upgrade resumes once the other window closes. Do not
    // abandon its drafts, or cache a rejected promise for the entire run.
    request.onblocked = () => setCacheBlocked(true);
    request.onerror = () => reject(request.error);
  });
  opening = pending;
  void pending.catch(() => {
    if (opening === pending) opening = undefined;
    setCacheBlocked(false);
  });
  return pending;
}

function settled<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function finished(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    // A request's error bubbles before the transaction acquires its own.
    transaction.onerror = (event) => reject((event.target as IDBRequest).error ?? transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
}

// Keep a fence even for a first snapshot still being encrypted in another
// window. Restoring that id starts a new lifetime. An old writer never
// becomes valid again. Unsent work is independent of these transactions.
interface Lifetime { id: string; generation: number; history?: number }
const lifetime = (id: string) => generations.get(id)?.generation ?? 0;
const historyRevision = (id: string) => generations.get(id)?.history ?? 0;
const fence = (tx: IDBTransaction, id: string) =>
  settled<Lifetime | undefined>(tx.objectStore(LIFETIMES).get(id));

// A different window can repair the transcript without a catalog change.
// A read or an authoritative open can adopt its revision. An old
// encryption job keeps the revision it started with.
function followHistory(row?: Lifetime) {
  if (row && row.generation === lifetime(row.id) && (row.history ?? 0) > historyRevision(row.id)) {
    generations.set(row.id, row);
  }
}

/** A live view can reconnect without reading a fresh snapshot from disk. */
export async function acceptHistory(id: string) {
  const generation = lifetime(id);
  if (generation < 0 || retiring) return;
  try {
    const db = await database();
    const row = await fence(db.transaction(LIFETIMES), id);
    if (generation === lifetime(id)) followHistory(row);
  } catch {
    // A later disk read or reconnect can resume caching.
  }
}

async function writable(tx: IDBTransaction, id: string, expected: number, history?: number) {
  if (expected < 0) return false;
  const row = await fence(tx, id);
  return expected === (row?.generation ?? 0) && (history === undefined || history === (row?.history ?? 0));
}

export async function catalogCache(purged: Set<string>, live?: Set<string>) {
  for (const id of purged) generations.set(id, { id, generation: -1 });
  try {
    const db = await database();
    const stores = [LIFETIMES, SESSIONS, ITEMS, REPLAYS, ASSETS, SIZES, REVIEWS];
    const tx = db.transaction(purged.size ? stores : [LIFETIMES], "readwrite");
    const guard = tx.objectStore(LIFETIMES);
    const one = (live?.size ?? 0) + purged.size === 1 ? (purged.size ? purged : live)?.values().next().value : undefined;
    const rows = await settled<Lifetime[]>(guard.getAll(one));
    const remove = new Map(Array.from(purged, (id) => [id, -1]));
    for (const row of rows) {
      const { id, generation } = row;
      if (generation < 0 && live?.has(id)) {
        guard.put({ id, generation: -generation });
        generations.set(id, { id, generation: -generation });
      } else if (generation >= 0 && purged.has(id)) {
        remove.set(id, -(generation + 1));
      } else {
        generations.set(id, row);
        if (generation < 0) remove.delete(id);
      }
    }
    for (const [id, generation] of remove) {
      generations.set(id, { id, generation });
      guard.put({ id, generation });
      tx.objectStore(SESSIONS).delete(id);
      tx.objectStore(ITEMS).delete(itemsFrom(id, -1));
      dropReplay(tx.objectStore(REPLAYS), id);
      tx.objectStore(REVIEWS).delete(IDBKeyRange.bound([id], [id, []]));
      const sizes = tx.objectStore(SIZES);
      const refs = sizes.index("session").getAll(id);
      refs.onsuccess = () => {
        // Several deleted threads can share one entry in this transaction.
        for (const row of refs.result) keepReaders(tx, row, (reader) => !remove.has(reader));
      };
    }
    await finished(tx);
  } catch {
    // The next authoritative Hub snapshot retries an interrupted purge.
  }
}

interface StoredMessage {
  key: string;
  revision: number;
  sealed: string;
}

// String keys hold metadata. Composite keys hold independent encrypted
// file bytes so loading an outbox or changing status never reads a file.
const recordKeys = () => IDBKeyRange.upperBound([], true);
export async function savedMessages(): Promise<StoredMessage[]> {
  const db = await database();
  return settled(db.transaction(OUTGOING).objectStore(OUTGOING).getAll(recordKeys()));
}

function quota(error: unknown): boolean {
  return error instanceof DOMException && error.name === "QuotaExceededError";
}

// Retry the entire compare-and-write after freeing disposable history.
// Another window may have edited the same record while space was made.
async function updateRecord(
  name: string, key: string, revision: number | undefined, change: (store: IDBObjectStore) => void, removing = false,
): Promise<boolean> {
  for (let attempt = 0; ; attempt++) {
    const db = await database();
    const tx = db.transaction(name, "readwrite");
    try {
      const store = tx.objectStore(name);
      const previous = await settled(store.get(key));
      if ((revision !== undefined && (previous?.revision ?? 0) !== revision) ||
          (!removing && leavePending())) return false;
      change(store);
      await finished(tx);
      return true;
    } catch (error) {
      try { tx.abort(); } catch { /* already aborted */ }
      if (attempt >= 2 || !quota(error)) throw error;
      await pruneSessions(() => attempt === 0, true);
    }
  }
}

export async function messageFile(key: string, index: number): Promise<Uint8Array<ArrayBuffer> | undefined> {
  const db = await database();
  return (await settled(db.transaction(OUTGOING).objectStore(OUTGOING).get([key, index])))?.bytes;
}

// A receipt can retire any revision. Posting or withdrawing must still
// apply to the version the sending window saw.
export function writeMessage(
  key: string, revision?: number, sealed?: string, files?: Uint8Array<ArrayBuffer>[],
): Promise<boolean> {
  return updateRecord(OUTGOING, key, revision, (store) => {
    if (sealed) {
      store.put({ key, revision: (revision ?? 0) + 1, sealed } satisfies StoredMessage);
      files?.forEach((bytes, index) => store.put({ key: [key, index], bytes }));
    } else {
      store.delete(key);
      store.delete(IDBKeyRange.bound([key], [key, []]));
    }
  }, !sealed);
}

// Every editor has its own record, including the attachments that have not
// finished uploading. No cache eviction can remove unsent work.
export interface StoredEdit {
  kind?: "answer" | "note";
  id: string;
  key: string;
  revision: number;
  at: number;
  sealed: string;
}

export async function savedEdits(): Promise<StoredEdit[]> {
  const db = await database();
  return settled(db.transaction(EDITS).objectStore(EDITS).getAll(recordKeys()));
}

export async function editFile(key: string, address: string): Promise<Uint8Array<ArrayBuffer> | undefined> {
  const db = await database();
  return settled(db.transaction(EDITS).objectStore(EDITS).get([key, address]));
}

export function writeEdit(
  key: string, revision: number, change: (store: IDBObjectStore) => void,
): Promise<boolean> {
  return updateRecord(EDITS, key, revision, change);
}

export async function pendingWork() {
  const db = await database();
  const tx = db.transaction([EDITS, OUTGOING]);
  const [edits, messages] = await Promise.all([
    settled(tx.objectStore(EDITS).count(recordKeys())), settled(tx.objectStore(OUTGOING).count(recordKeys())),
  ]);
  return { edits, messages };
}

const itemsFrom = (id: string, from: number) => IDBKeyRange.bound([id, from], [id, Infinity]);

export async function readLists<T>(): Promise<T | undefined> {
  try {
    const db = await database();
    const data = await settled<Sealed | undefined>(db.transaction(LISTS).objectStore(LISTS).get(0));
    if (data) return await (await cacheCipher(NAME)).read<T>(LISTS, data);
  } catch {
    // The Hub can supply another copy.
  }
}

let listWrite = 0;
export async function writeLists(lists: unknown): Promise<void> {
  const token = ++listWrite;
  const generation = epoch;
  try {
    const db = await database();
    const data = await (await cacheCipher(NAME)).write(LISTS, lists);
    if (generation !== epoch || token !== listWrite || retiring) return;
    const tx = db.transaction(LISTS, "readwrite");
    tx.objectStore(LISTS).put(data, 0);
    await finished(tx);
  } catch {
    // Not kept: the hub sends them again.
  }
}

/** Only previously opened conversations can resume their background subscriptions. */
export async function recentSessions(): Promise<Kept[]> {
  try {
    const db = await database();
    const all = await settled<Kept[]>(db.transaction(SESSIONS).objectStore(SESSIONS).getAll());
    return all.filter(({ protocol, seq, len, bytes }) =>
      protocol === PROTOCOL_VERSION && seq && len && len <= 12000 && bytes <= 12 << 20).sort((a, b) => b.at - a.at);
  } catch {
    return [];
  }
}

function pruneSoon() {
  sweep ??= window.setTimeout(() => {
    sweep = undefined;
    void pruneSessions(() => true);
  }, 750);
}

interface Replay extends Kept {
  base: number;
  preview?: Sealed;
}

function dropReplay(store: IDBObjectStore, id: string) {
  store.delete(id);
  store.delete(itemsFrom(id, 0));
}

// The machine rejected this cursor. Forget only that snapshot and its
// incomplete suffix. Fence off old encryption jobs in every window without
// invalidating file downloads, review comments or unsent work.
export async function rejectHistory(
  id: string, owner: string, seq: number, len: number, through: number, cached?: number,
) {
  const generation = lifetime(id);
  if (generation < 0 || !through || retiring) return;
  const history = historyRevision(id);
  try {
    const db = await database();
    const tx = db.transaction([LIFETIMES, SESSIONS, ITEMS, REPLAYS], "readwrite");
    const sessions = tx.objectStore(SESSIONS);
    const replays = tx.objectStore(REPLAYS);
    const [row, kept, replay] = await Promise.all([
      fence(tx, id), settled<Kept | undefined>(sessions.get(id)),
      settled<Replay | undefined>(replays.get(id)),
    ]);
    followHistory(row);
    if (generation !== (row?.generation ?? 0) || history !== (row?.history ?? 0)) return;
    if (kept && (kept.owner !== owner || kept.protocol !== PROTOCOL_VERSION ||
      !(kept.seq === seq && kept.len === len || kept.seq === cached && kept.seq < seq))) return;
    if (replay && (replay.owner !== owner || replay.protocol !== PROTOCOL_VERSION ||
      replay.base !== (kept?.seq ?? 0) || replay.seq > through)) return;
    const next = { id, generation, history: history + 1 };
    tx.objectStore(LIFETIMES).put(next);
    sessions.delete(id);
    tx.objectStore(ITEMS).delete(itemsFrom(id, -1));
    dropReplay(replays, id);
    await finished(tx);
    if (generation === lifetime(id) && history === historyRevision(id)) generations.set(id, next);
  } catch {
    // A failed cleanup cannot delay the live retry.
  }
}

interface Block {
  slot: number;
  data: Sealed;
  large?: boolean;
}

const codec = (owner: string, id: string) => cacheCipher(NAME, PROTOCOL_VERSION, owner, id);

// Encrypt outside IndexedDB transactions. Re-check the exact prefix before
// committing; a second window may have finished, evicted or rewound it.
export async function saveReplay(id: string, owner: string, base: number, history: History, preview?: Item[]) {
  const expected = lifetime(id);
  const revision = historyRevision(id);
  if (expected < 0 || history.through <= base || history.bytes > BYTES_KEPT) return;
  const generation = epoch;
  let tx: IDBTransaction | undefined;
  try {
    const [db, cipher] = await Promise.all([database(), codec(owner, id)]);
    const previous = await settled<Replay | undefined>(db.transaction(REPLAYS).objectStore(REPLAYS).get(id));
    const prior = previous?.owner === owner && previous.protocol === PROTOCOL_VERSION && previous.base === base
      ? previous : undefined;
    if (prior && prior.seq >= history.through) return;
    const through = history.through;
    const rows = history.since(prior?.seq ?? base);
    let bytes = prior?.bytes ?? 0;
    let len = prior?.len ?? 0;
    const groups: { slot: number; items: Item[] }[] = [];
    for (let i = 0; i < rows.length;) {
      const start = i;
      const before = bytes;
      while (i < rows.length && bytes - before < 512 << 10 && i - start < 256) bytes += itemSize(rows[i++]);
      groups.push({ slot: len, items: rows.slice(start, i) });
      len += i - start;
    }
    const blocks = await batches(groups, async ({ slot, items }) => ({
      slot, data: await cipher.write("replay:" + base + ":" + slot, items),
    }));
    const shown = preview ? await cipher.write("preview:" + base, preview) : prior?.preview;
    if (generation !== epoch || retiring) return;
    tx = db.transaction([SESSIONS, REPLAYS, LIFETIMES], "readwrite");
    const store = tx.objectStore(REPLAYS);
    const [allowed, kept, current] = await Promise.all([
      writable(tx, id, expected, revision),
      settled<Kept | undefined>(tx.objectStore(SESSIONS).get(id)), settled<Replay | undefined>(store.get(id)),
    ]);
    if (!allowed) return;
    if (base && (kept?.owner !== owner || kept.seq !== base || kept.protocol !== PROTOCOL_VERSION)) return;
    if (kept?.owner === owner && kept.protocol === PROTOCOL_VERSION && kept.seq > base) return;
    if (!sameVersion(previous, current) || previous?.base !== current?.base) return;
    if (!prior && current) dropReplay(store, id);
    for (const block of blocks) store.put(block, [id, block.slot]);
    store.put({ protocol: PROTOCOL_VERSION, id, owner, base, seq: through, len, bytes, at: Date.now(),
      preview: shown } satisfies Replay, id);
    await finished(tx);
    pruneSoon();
  } catch {
    try { tx?.abort(); } catch { /* already aborted */ }
  }
}

function sameVersion(a?: Kept, b?: Kept): boolean {
  return a?.seq === b?.seq && a?.len === b?.len && a?.owner === b?.owner && a?.at === b?.at;
}

export interface Restored {
  seq: number;
  items: Item[];
  replay?: History;
  preview?: Item[];
}

interface Reader {
  needed: () => boolean;
  preview?: (items: Item[]) => void;
  reserve?: (bytes: number) => void;
}
interface Restore {
  readers: Reader[];
  preview?: Item[];
  bytes?: number;
  result: Promise<Restored | undefined>;
}
const restoring = new Map<string, Restore>();
const waiting: (() => void)[] = [];
let decoding = 0;

// Returning to a conversation before its disk read completes joins that
// read. A discarded view yields its slot before the next WebCrypto batch.
export function readSession(
  sessionId: string, owner: string, preview?: Reader["preview"], needed = () => true, reserve?: Reader["reserve"],
): Promise<Restored | undefined> {
  const expected = lifetime(sessionId);
  if (expected < 0) return Promise.resolve(undefined);
  let revision = historyRevision(sessionId);
  const generation = epoch;
  const key = JSON.stringify([sessionId, owner, generation, expected, revision]);
  const valid = () => generation === epoch && expected === lifetime(sessionId) &&
    revision === historyRevision(sessionId) && !retiring;
  const current = restoring.get(key);
  const reader = { needed, preview, reserve };
  if (current) {
    const { bytes, preview: rows } = current;
    current.readers.push(reader);
    if (bytes !== undefined || rows) queueMicrotask(() => {
      if (restoring.get(key) !== current || !valid()) return;
      if (bytes !== undefined && needed()) reserve?.(bytes);
      if (rows && needed()) preview?.(rows);
    });
    return current.result;
  }
  const live = (row?: Lifetime) => {
    if (row && row.generation !== expected) return false;
    if (row?.history !== undefined) {
      followHistory(row);
      revision = row.history;
    }
    if (valid() && task.readers.some((r) => r.needed())) return true;
    if (restoring.get(key) === task) restoring.delete(key);
    return false;
  };
  const start = async () => {
    if (decoding >= 2) await new Promise<void>((resume) => waiting.push(resume));
    else decoding++;
    // Defer even the first read until the caller's view is registered.
    await Promise.resolve();
    try {
      if (live()) return await decodeSession(sessionId, owner, live, (rows) => {
        if (restoring.get(key) !== task || !live()) return;
        task.preview = rows;
        for (const r of task.readers) if (r.needed()) r.preview?.(rows);
      }, (bytes) => {
        task.bytes = bytes;
        for (const r of task.readers) if (r.needed()) r.reserve?.(bytes);
      });
    } finally {
      if (restoring.get(key) === task) restoring.delete(key);
      const next = waiting.pop();
      if (next) next();
      else decoding--;
    }
  };
  const task: Restore = { readers: [reader], result: start() };
  restoring.set(key, task);
  return task.result;
}

/** Slot -1 holds a small encrypted tail for large snapshots. It cannot
 * advance the verified version cursor. */
async function decodeSession(
  sessionId: string, owner: string, live: (row?: Lifetime) => boolean, preview: (items: Item[]) => void,
  reserve: (bytes: number) => void,
): Promise<Restored | undefined> {
  try {
    const [db, cipher] = await Promise.all([database(), codec(owner, sessionId)]);
    if (!live()) return;
    const transaction = db.transaction([LIFETIMES, SESSIONS, ITEMS, REPLAYS]);
    const store = transaction.objectStore(REPLAYS);
    const items = transaction.objectStore(ITEMS);
    const [row, kept, saved, tail] = await Promise.all([
      fence(transaction, sessionId),
      settled<Kept | undefined>(transaction.objectStore(SESSIONS).get(sessionId)),
      settled<Replay | undefined>(store.get(sessionId)),
      settled<Sealed | undefined>(items.get([sessionId, -1])),
    ]);
    const found = kept?.owner === owner && kept.protocol === PROTOCOL_VERSION ? kept : undefined;
    const seq = found?.seq ?? 0;
    const prefix = saved?.owner === owner && saved.protocol === PROTOCOL_VERSION && saved.base === seq ? saved : undefined;
    if (!live(row) || (!found && !prefix)) return;
    // A tab may already be in the warm set. Let it yield before reading
    // blocks, including a replay that has no readable base yet.
    reserve((found?.bytes ?? 0) + (prefix?.bytes ?? 0));
    if (!live()) return;
    if (tail && found) {
      void cipher.read<Item[]>("tail:" + seq + ":" + found.len, tail).then(preview).catch(() => {});
    }
    const range = itemsFrom(sessionId, 0);
    const [records, pages] = await Promise.all([
      found ? settled<Block[]>(items.getAll(range)) : [],
      prefix ? settled<Block[]>(store.getAll(range)) : [],
    ]);
    const list: Page = [];
    if (!live()) return;
    const decoded = await batches(records, ({ slot, large, data }) =>
      cipher.read<Item | Page>(large ? "row:" + slot : slot, data), live);
    for (const record of decoded) {
      if (Array.isArray(record)) list.push(...record);
      else if (list[record.ord] === record.seq) list[record.ord] = record;
      else return;
    }
    // An absent page or detached row invalidates the cursor too.
    if ((found?.len ?? 0) !== list.length ||
        !list.every((item, index): item is Item =>
          typeof item !== "number" && item.ord === index && item.seq <= (found?.seq ?? 0))) return;
    const result: Restored = { seq, items: list };
    if (prefix) {
      const history = new History();
      let count = 0;
      for (const page of await batches(pages, ({ slot, data }) =>
        cipher.read<Item[]>("replay:" + seq + ":" + slot, data), live)) {
        history.stage(page);
        count += page.length;
      }
      if (count === prefix.len && history.through === prefix.seq) {
        result.replay = history;
        if (prefix.preview) result.preview = await cipher.read("preview:" + seq, prefix.preview);
      }
    }
    if (live()) return result;
  } catch {
    return undefined;
  }
}

/** Keeps a session level with what is shown: `changed` are the items that
 *  are new or different, `len` is how many the session has, and `seq` the
 *  version all of them reach. One transaction, so a kept session is never
 *  half of one state and half of another. */
export type CacheWrite = "saved" | "missing" | "newer" | "failed";

const pageAt = (ord: number) => ord - ord % PAGE_SIZE;

async function preparePage(cipher: Cipher, slot: number, size: number, edits: Item[], old?: Block) {
  const rows = old ? await cipher.read<Page>(slot, old.data) : [];
  const detached: Item[] = [];
  const removed: number[] = [];
  for (const item of edits) {
    const index = item.ord - slot;
    if (itemSize(item) > INLINE_BYTES) {
      detached.push(item);
      rows[index] = item.seq;
    } else {
      if (typeof rows[index] === "number") removed.push(item.ord);
      rows[index] = item;
    }
  }
  rows.length = size;
  for (let i = 0; i < size; i++) {
    const row = rows[i];
    if (typeof row !== "number" && row?.ord !== slot + i) return;
  }
  return { block: { slot, data: await cipher.write(slot, rows) }, detached, removed };
}

export async function writeSession(
  sessionId: string, owner: string, seq: number, len: number, bytes: number, changed: Item[], base: number,
  preview?: Item[],
): Promise<CacheWrite> {
  const expected = lifetime(sessionId);
  if (expected < 0 || bytes > BYTES_KEPT) return "failed";
  const revision = historyRevision(sessionId);
  const full = changed.length === len;
  const generation = epoch;
  for (let attempt = 0; attempt < 2; attempt++) {
    let tx: IDBTransaction | undefined;
    try {
      const [db, cipher] = await Promise.all([database(), codec(owner, sessionId)]);
      const before = db.transaction([SESSIONS, ITEMS]);
      const kept = await settled<Kept | undefined>(before.objectStore(SESSIONS).get(sessionId));
      const same = kept?.owner === owner && kept.protocol === PROTOCOL_VERSION;
      if (same && (kept.seq > seq || (kept.seq === seq && kept.len < len))) return "newer";
      if (!full && (!same || kept.seq !== base)) return "missing";
      const pages = new Map<number, Item[]>();
      for (const item of changed) {
        const first = pageAt(item.ord);
        const page = pages.get(first);
        if (page) page.push(item);
        else pages.set(first, [item]);
      }
      if (kept && len < kept.len && len % PAGE_SIZE && !pages.has(pageAt(len))) pages.set(pageAt(len), []);
      const source = before.objectStore(ITEMS);
      const reads = await Promise.all([...pages].map(async ([slot, edits]) => ({
        slot, edits, old: full || slot >= (kept?.len ?? 0) ? undefined :
          await settled<Block | undefined>(source.get([sessionId, slot])),
      })));
      const ready = await batches(reads, ({ slot, edits, old }) =>
        preparePage(cipher, slot, Math.min(PAGE_SIZE, len - slot), edits, old));
      if (ready.some((page) => !page)) return "missing";
      const detached = await batches(ready.flatMap((page) => page!.detached), async (item) => ({
        slot: item.ord, large: true, data: await cipher.write("row:" + item.ord, item),
      }));
      const tail = preview?.length ? await cipher.write("tail:" + seq + ":" + len, preview) : undefined;
      if (generation !== epoch || retiring) return "failed";
      tx = db.transaction([SESSIONS, ITEMS, REPLAYS, LIFETIMES], "readwrite");
      const sessions = tx.objectStore(SESSIONS);
      const [allowed, current] = await Promise.all([
        writable(tx, sessionId, expected, revision), settled<Kept | undefined>(sessions.get(sessionId)),
      ]);
      if (!allowed) return "failed";
      if (!sameVersion(kept, current)) {
        if (!attempt) continue;
        return current?.owner === owner && current.seq >= seq ? "newer" : "missing";
      }
      const items = tx.objectStore(ITEMS);
      items.delete(itemsFrom(sessionId, full ? -1 : len));
      if (tail) items.put(tail, [sessionId, -1]);
      else if (!full) items.delete([sessionId, -1]);
      for (const page of ready) {
        const { block, removed } = page!;
        items.put(block, [sessionId, block.slot]);
        for (const ord of removed) items.delete([sessionId, ord, 1]);
      }
      for (const row of detached) items.put(row, [sessionId, row.slot, 1]);
      sessions.put({ protocol: PROTOCOL_VERSION, id: sessionId, owner, seq, len, bytes, at: Date.now() } satisfies Kept);
      const replays = tx.objectStore(REPLAYS);
      const partial = await settled<Replay | undefined>(replays.get(sessionId));
      if (partial && partial.base !== seq) dropReplay(replays, sessionId);
      await finished(tx);
      pruneSoon();
      return "saved";
    } catch (error) {
      try { tx?.abort(); } catch { /* already aborted */ }
      if (attempt || !quota(error)) break;
      await pruneSessions(() => true, true);
    }
  }
  return "failed";
}

/** Forgets the sessions `keep` says no to, and the ones written longest ago
 *  beyond what is kept. */
export async function pruneSessions(keep: (sessionId: string) => boolean, pressure = false): Promise<void> {
  try {
    const db = await database();
    const transaction = db.transaction([SESSIONS, ITEMS, REPLAYS, ASSETS, SIZES], "readwrite");
    const sessions = transaction.objectStore(SESSIONS);
    const store = transaction.objectStore(REPLAYS);
    const [all, partial, assets] = await Promise.all([
      settled<Kept[]>(sessions.getAll()), settled<Replay[]>(store.getAll(recordKeys())),
      settled<AssetSize[]>(transaction.objectStore(SIZES).getAll()),
    ]);
    let available = pressure ? 0 : ASSET_LIMIT;
    let entries = 0;
    for (const entry of assets.sort((a, b) => b.at - a.at)) {
      if (entry.bytes > available || entries >= 4096) {
        transaction.objectStore(SIZES).delete(entry.key);
        transaction.objectStore(ASSETS).delete(entry.key);
      } else if (keepReaders(transaction, entry, keep)) {
        available -= entry.bytes;
        entries++;
      }
    }
    // Count a readable base and its replay as one session. A full cache
    // must still make room for a recently paused, large first download.
    const groups = new Map<string, { snapshot?: Kept; replay?: Replay; at: number }>();
    for (const snapshot of all) groups.set(snapshot.id, { snapshot, at: snapshot.at });
    for (const replay of partial) {
      const group = groups.get(replay.id);
      const current = group?.snapshot;
      if (pressure || replay.protocol !== PROTOCOL_VERSION || replay.base !== (current?.seq ?? 0) ||
          (current && current.owner !== replay.owner)) dropReplay(store, replay.id);
      else groups.set(replay.id, { snapshot: current, replay, at: Math.max(group?.at ?? 0, replay.at) });
    }
    const newest = Array.from(groups).sort(([, a], [, b]) => b.at - a.at);
    const limit = pressure ? Math.floor(newest.length / 2) : SESSIONS_KEPT;
    let bytes = BYTES_KEPT;
    let count = 0;
    for (const [id, { snapshot, replay }] of newest) {
      const size = snapshot?.bytes ?? 0;
      if (count < limit && keep(id) && size <= bytes) {
        if (replay && size + replay.bytes > bytes) dropReplay(store, id);
        else if (replay) bytes -= replay.bytes;
        bytes -= size;
        count++;
      } else {
        sessions.delete(id);
        transaction.objectStore(ITEMS).delete(itemsFrom(id, -1));
        if (replay) dropReplay(store, id);
      }
    }
    await finished(transaction);
  } catch {
    // Kept a while longer.
  }
}

interface AssetSize {
  key: string;
  sessions: string[];
  at: number;
  bytes: number;
}

function keepReaders(tx: IDBTransaction, row: AssetSize, keep: (id: string) => boolean) {
  const sessions = row.sessions.filter(keep);
  if (!sessions.length) {
    tx.objectStore(SIZES).delete(row.key);
    tx.objectStore(ASSETS).delete(row.key);
    return false;
  }
  if (sessions.length !== row.sessions.length) tx.objectStore(SIZES).put({ ...row, sessions }, row.key);
  return true;
}

// Sharing is limited to live machine paths. Relative names with no known
// base, historical runs and review state cannot alias another thread.
export function assetScope(session: string, owner: string, kind: string, path: string) {
  const shared = owner && (kind === "file" || kind === "dir") && /^(?:\/|[A-Za-z]:\/|~(?:\/|$))/.test(path);
  return JSON.stringify([NAME, shared ? null : session, owner, kind, path]);
}

// Opaque keys reveal neither paths nor content hashes. Asset metadata is
// encrypted with the same binding as the bytes. No base64 copy on disk.
export function asset<T>(session: string, owner: string, kind: string, path: string) {
  const generation = epoch;
  const expected = lifetime(session);
  const review = kind === "review";
  const table = review ? REVIEWS : ASSETS;
  const addressOf = (digest: string) => review ? [session, digest] : digest;
  const valid = () => (review || generation === epoch) && expected >= 0 && expected === lifetime(session) && !retiring;
  const scope = assetScope(session, owner, kind, path);
  let address: Promise<string> | undefined;
  const key = () => address ??= deviceAddress(scope);
  // Always update references in the same transaction as the lifetime
  // check, even when another window is purging the original reader.
  const retain = async (tx: IDBTransaction, address: string) => {
    const sizes = tx.objectStore(SIZES);
    const [eligible, row] = await Promise.all([
      writable(tx, session, expected), settled<AssetSize | undefined>(sizes.get(address)),
    ]);
    if (!valid() || !eligible || !row) return false;
    const known = row.sessions.includes(session);
    if (!known) row.sessions.push(session);
    if (!known || Date.now() - row.at > 60_000) sizes.put({ ...row, at: Date.now() }, address);
    return true;
  };
  return {
    async retain() {
      if (review || !valid()) return;
      try {
        const [db, address] = await Promise.all([database(), key()]);
        const tx = db.transaction([SIZES, LIFETIMES], "readwrite");
        await Promise.all([retain(tx, address), finished(tx)]);
      } catch {
        // A memory hit is still usable without a disk copy.
      }
    },
    async read() {
      if (!valid()) return;
      try {
        const [db, address] = await Promise.all([database(), key()]);
        // Read the same copy whose ownership was checked, even if another
        // window purges the session or writes a new file at this path.
        const tx = review ? db.transaction([table, LIFETIMES])
          : db.transaction([table, SIZES, LIFETIMES], "readwrite");
        const [eligible, stored] = await Promise.all([
          review ? writable(tx, session, expected) : retain(tx, address),
          settled<{ header: Sealed; file?: Sealed } | undefined>(tx.objectStore(table).get(addressOf(address))),
          finished(tx),
        ]);
        if (!eligible || !stored || !valid()) return;
        const cipher = await cacheCipher(NAME, table, address);
        const [meta, bytes] = await Promise.all([
          cipher.read<T>("header", stored.header),
          stored.file && cipher.open("bytes:" + hex(stored.header.subarray(0, 12)), stored.file),
        ]);
        if (valid()) return { meta, bytes };
      } catch {
        // Damaged, missing or inaccessible data is always a cache miss.
      }
    },
    async drop() {
      try {
        const [db, address] = await Promise.all([database(), key()]);
        const tx = db.transaction([SIZES, table, LIFETIMES], "readwrite");
        if (!valid() || !await writable(tx, session, expected)) return;
        if (review) tx.objectStore(table).delete(addressOf(address));
        else {
          const row = await settled<AssetSize | undefined>(tx.objectStore(SIZES).get(address));
          if (row) keepReaders(tx, row, (id) => id !== session);
        }
        await finished(tx);
      } catch {
        // Disposable cache only.
      }
    },
    async write(meta: T, data?: ArrayBuffer) {
      if (!valid()) return;
      try {
        const [db, address] = await Promise.all([database(), key()]);
        const cipher = await cacheCipher(NAME, table, address);
        const header = await cipher.write("header", meta);
        const file = data && await cipher.seal("bytes:" + hex(header.subarray(0, 12)), new Uint8Array(data));
        if (!valid()) return;
        const tx = db.transaction([SIZES, table, LIFETIMES], "readwrite");
        if (!valid() || !await writable(tx, session, expected)) return;
        const bytes = header.byteLength + (file?.byteLength ?? 0);
        if (!review) {
          const sizes = tx.objectStore(SIZES);
          const row = await settled<AssetSize | undefined>(sizes.get(address));
          const sessions = row?.sessions ?? [];
          if (!sessions.includes(session)) sessions.push(session);
          sizes.put({ key: address, sessions, at: Date.now(), bytes } satisfies AssetSize, address);
        }
        tx.objectStore(table).put({ header, file }, addressOf(address));
        await finished(tx);
        if (!review) pruneSoon();
      } catch (error) {
        if (quota(error)) await pruneSessions(() => true, true);
      }
    },
  };
}

export async function cacheUsage() {
  const db = await database();
  const tx = db.transaction([LISTS, SESSIONS, REPLAYS, SIZES]);
  const [lists, kept, prefixes, files] = await Promise.all([
    settled<Sealed | undefined>(tx.objectStore(LISTS).get(0)),
    settled<Kept[]>(tx.objectStore(SESSIONS).getAll()),
    settled<Replay[]>(tx.objectStore(REPLAYS).getAll(recordKeys())),
    settled<AssetSize[]>(tx.objectStore(SIZES).getAll()),
  ]);
  const sum = (rows: { bytes: number }[]) => rows.reduce((n, row) => n + row.bytes, 0);
  return { history: (lists?.byteLength ?? 0) + sum(kept) + sum(prefixes), assets: sum(files) };
}

const invalidations = new Set<() => void>();

export function onClearDownloads(cancel: () => void) {
  invalidations.add(cancel);
}

export async function clearDownloads() {
  ++epoch;
  for (const cancel of invalidations) cancel();
  const db = await database();
  const tx = db.transaction(DISPOSABLE, "readwrite");
  for (const name of DISPOSABLE) tx.objectStore(name).clear();
  await finished(tx);
}

/** Forgets everything: the device leaves its hub. */
export async function clearCache(): Promise<void> {
  // Late subscription writes cannot recreate the profile after deletion.
  retiring = true;
  window.clearTimeout(sweep);
  (await opening?.catch(() => undefined))?.close();
  await deleteCache(NAME);
}

export function deleteCache(name: string) {
  return new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("close other windows and retry"));
  });
}
