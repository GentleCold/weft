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
import { itemSize } from "./history";
import { leavePending, profileKey } from "../state/pairing";

const NAME = profileKey("weft");
const VERSION = 9;
const OUTGOING = "outgoing";
const EDITS = "edits";
/** The hub's lists at key 0, encrypted composer hints by session id. */
const LISTS = "lists";
/** A session's `Kept`, by session id. */
const SESSIONS = "sessions";
/** Contiguous pages keyed by session and first position. One edit
 * rewrites at most one page, even in a very long conversation. */
const ITEMS = "items";
const ASSETS = "assets";
const SIZES = "sizes";
const REVIEWS = "reviews";
const LIFETIMES = "lifetimes";
const generations = new Map<string, Lifetime>();
const DISPOSABLE = [LISTS, SESSIONS, ITEMS, ASSETS, SIZES];
let epoch = 0;
const PAGE_SIZE = 64;
const MAX_ROWS = 12_000;
// A large row is stored at [id, ord, 1], immediately after its page key
// in index order. Its version in the page binds the two records together.
type Page = (Item | number)[];
const INLINE_BYTES = 8 << 10;
/** The sessions kept: the ones opened longest ago make room. */
const SESSIONS_KEPT = 160;
const BYTES_KEPT = 768 << 20;
const ASSET_LIMIT = 1024 ** 3;
let sweep: number | undefined;

interface Snapshot {
  /** Highest confirmed version, even if the newest edit is no longer in the suffix. */
  seq: number;
  /** Absolute bounds [start, len). */
  start: number;
  /** Changes to rows before start invalidate the corresponding panels. */
  earlier?: number;
  len: number;
  bytes: number;
}

interface Kept extends Snapshot {
  protocol: number;
  owner: string;
  id: string;
  pages: Sealed;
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
    request.onupgradeneeded = ({ oldVersion }) => {
      if (oldVersion !== 0) {
        request.transaction!.abort();
        return;
      }
      const db = request.result;
      db.createObjectStore(OUTGOING, { keyPath: "key" });
      db.createObjectStore(EDITS);
      db.createObjectStore(REVIEWS);
      db.createObjectStore(LIFETIMES, { keyPath: "id" });
      for (const name of DISPOSABLE) {
        const store = db.createObjectStore(name, name === SESSIONS ? { keyPath: "id" } : undefined);
        if (name === SIZES) store.createIndex("session", "sessions", { multiEntry: true });
      }
    };
    request.onsuccess = () => {
      setCacheBlocked(false);
      const db = request.result;
      const stores = [OUTGOING, EDITS, REVIEWS, LIFETIMES, ...DISPOSABLE];
      if (!stores.every((name) => db.objectStoreNames.contains(name))) {
        db.close();
        reject(new Error("incomplete cache"));
        return;
      }
      const forget = () => { if (opening === pending) opening = undefined; };
      db.onversionchange = () => { forget(); db.close(); };
      db.onclose = forget;
      resolve(db);
    };
    // Opening resumes once the other window closes. Do not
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
    const stores = [LIFETIMES, LISTS, SESSIONS, ITEMS, ASSETS, SIZES, REVIEWS];
    const tx = db.transaction(purged.size ? stores : [LIFETIMES], "readwrite");
    const guard = tx.objectStore(LIFETIMES);
    const one = (live?.size ?? 0) + purged.size === 1
      ? (purged.size ? purged : live)?.values().next().value : undefined;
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
      tx.objectStore(LISTS).delete(id);
      tx.objectStore(SESSIONS).delete(id);
      tx.objectStore(ITEMS).delete(itemsFrom(id, -1));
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
  name: string, key: IDBValidKey, revision: number | undefined,
  change: (store: IDBObjectStore) => void, removing = false,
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
  kind?: "answer";
  id: string;
  key: string;
  revision: number;
  at: number;
  sealed: string;
}

// Old notebook drafts have only a string-keyed header. Delete at the
// cursor so a stale or malformed header cannot name a different record.
export async function savedEdits(): Promise<StoredEdit[]> {
  const db = await database();
  const tx = db.transaction(EDITS, "readwrite");
  const active: StoredEdit[] = [];
  const request = tx.objectStore(EDITS).openCursor(recordKeys());
  request.onsuccess = () => {
    const row = request.result;
    if (!row) return;
    if (row.value?.kind === "note" && row.value.key === row.key && typeof row.key === "string") row.delete();
    else active.push(row.value);
    row.continue();
  };
  await finished(tx);
  return active;
}

// Compound keys keep completed snapshots out of draft recovery and the
// pending-work count. Fetch only this thread's headers, never its files.
export async function pendingStashThreads() {
  const db = await database();
  const range = IDBKeyRange.bound(["stash", ""], ["stash", []]);
  const keys = await settled(db.transaction(EDITS).objectStore(EDITS).getAllKeys(range));
  const ids = new Set<string>();
  for (const key of keys) {
    const [, id, mode] = String((key as string[])[1]).split(":");
    if (mode === "sync") ids.add(id);
  }
  return ids;
}

export async function savedStashes(id: string): Promise<StoredEdit[]> {
  const db = await database();
  const prefix = "stash:" + id + ":";
  const range = IDBKeyRange.bound(["stash", prefix], ["stash", prefix + "\uffff"]);
  return settled(db.transaction(EDITS).objectStore(EDITS).getAll(range));
}

export async function editFile(key: string, address: string): Promise<Uint8Array<ArrayBuffer> | undefined> {
  const db = await database();
  return settled(db.transaction(EDITS).objectStore(EDITS).get([key, address]));
}

export function writeEdit(
  key: string | string[], revision: number, change: (store: IDBObjectStore) => void,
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

// A directory refresh in one window must not overwrite another window's
// edits. Bind each hint to its own thread and keep list writes independent.
export async function readDraftMarks<T>(): Promise<Record<string, T>> {
  try {
    const db = await database();
    const store = db.transaction(LISTS).objectStore(LISTS);
    const range = IDBKeyRange.lowerBound("");
    const [keys, rows] = await Promise.all([settled(store.getAllKeys(range)), settled<Sealed[]>(store.getAll(range))]);
    const marks: Record<string, T> = {};
    if (!keys.length) return marks;
    const cipher = await cacheCipher(NAME, LISTS);
    await batches(keys.map((key, i) => [String(key), rows[i]] as const), async ([id, data]) => {
      try { marks[id] = await cipher.read<T>(id, data); } catch { /* Refresh on open. */ }
    });
    return marks;
  } catch {
    return {};
  }
}

const markWrites = new Map<string, symbol>();
export async function writeDraftMark(id: string, mark: unknown) {
  const expected = lifetime(id);
  if (expected < 0) return;
  const token = Symbol();
  markWrites.set(id, token);
  const generation = epoch;
  try {
    const db = await database();
    const data = mark ? await (await cacheCipher(NAME, LISTS)).write(id, mark) : undefined;
    if (generation !== epoch || markWrites.get(id) !== token || retiring) return;
    const tx = db.transaction([LISTS, LIFETIMES], "readwrite");
    if (!await writable(tx, id, expected)) return;
    if (data) tx.objectStore(LISTS).put(data, id);
    else tx.objectStore(LISTS).delete(id);
    await finished(tx);
  } catch {
    // Opening the composer restores its hint.
  } finally {
    if (markWrites.get(id) === token) markWrites.delete(id);
  }
}

// A single complete wire message can occupy 64 MiB (two bytes per
// character in the estimate). Restore large suffixes only on a deliberate visit.
function restorable({ start, len, seq, bytes, earlier = 0 }: Snapshot) {
  return Number.isSafeInteger(start) && Number.isSafeInteger(len) && start >= 0 &&
    (start < len || start === 0 && len === 0) && len - start <= MAX_ROWS &&
    Number.isSafeInteger(seq) && seq >= 0 &&
    Number.isSafeInteger(earlier) && earlier >= 0 && earlier <= seq &&
    Number.isSafeInteger(bytes) && bytes >= 0 && bytes <= 130 << 20;
}

/** Only previously opened conversations can resume their background subscriptions. */
export async function recentSessions(): Promise<Kept[]> {
  try {
    const db = await database();
    const all = await settled<Kept[]>(db.transaction(SESSIONS).objectStore(SESSIONS).getAll());
    return all.filter((row) => row.protocol === PROTOCOL_VERSION && row.seq && row.len > row.start &&
      row.bytes <= 4 << 20 && restorable(row)).sort((a, b) => b.at - a.at);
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

// Fence off writes to the rejected snapshot in every window. File downloads,
// review comments and unsent work have independent lifetimes.
export async function rejectHistory(
  id: string, owner: string, seq: number, len: number, cached?: number, start = 0,
) {
  const generation = lifetime(id);
  if (generation < 0 || !seq || retiring) return;
  const history = historyRevision(id);
  try {
    const db = await database();
    const tx = db.transaction([LIFETIMES, SESSIONS, ITEMS], "readwrite");
    const sessions = tx.objectStore(SESSIONS);
    const [row, kept] = await Promise.all([
      fence(tx, id), settled<Kept | undefined>(sessions.get(id)),
    ]);
    followHistory(row);
    if (generation !== (row?.generation ?? 0) || history !== (row?.history ?? 0)) return;
    if (kept && (kept.owner !== owner || kept.protocol !== PROTOCOL_VERSION || kept.start !== start ||
      !(kept.seq === seq && kept.len === len || kept.seq === cached && kept.seq < seq))) return;
    const next = { id, generation, history: history + 1 };
    tx.objectStore(LIFETIMES).put(next);
    sessions.delete(id);
    tx.objectStore(ITEMS).delete(itemsFrom(id, -1));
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

const snapshotKey = (start: number, key: string | number) => start + ":" + key;
const tailKey = (start: number, seq: number, len: number) => snapshotKey(start, "tail:" + seq + ":" + len);

// Seal the ordered page IVs with the cursor. An older page at the same slot
// can decrypt successfully but must never stand in for a newer edit.
const pageId = (data: Sealed) => data instanceof Uint8Array ? hex(data.subarray(0, 12)) : "";
const pageKey = ({ start, len, seq, earlier, bytes }: Snapshot) =>
  "pages:" + JSON.stringify([start, len, seq, earlier, bytes]);

// A single large reply can fill the entire suffix, leaving its prompt
// off screen. Seal the observed turn with the same cursor as its pages.
export interface ObservedTurn { turn: string | null; busy: boolean }
interface PageIndex { ids: string[]; observed?: ObservedTurn }

async function pageIndex(cipher: Cipher, kept: Kept) {
  const index = await cipher.read<PageIndex>(pageKey(kept), kept.pages).catch(() => undefined);
  if (Array.isArray(index?.ids) && index.ids.length === Math.ceil((kept.len - kept.start) / PAGE_SIZE)) return index;
}

function sameVersion(a?: Kept, b?: Kept): boolean {
  if (!a || !b) return a === b;
  return a.protocol === b.protocol && a.owner === b.owner && a.at === b.at && pageKey(a) === pageKey(b) &&
    pageId(a.pages) === pageId(b.pages);
}

export interface Restored {
  seq: number;
  /** items[i].ord is start + i. */
  start: number;
  items: Item[];
  earlier?: number;
  observed?: ObservedTurn;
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
    const transaction = db.transaction([LIFETIMES, SESSIONS, ITEMS]);
    const items = transaction.objectStore(ITEMS);
    const [row, kept, tail] = await Promise.all([
      fence(transaction, sessionId),
      settled<Kept | undefined>(transaction.objectStore(SESSIONS).get(sessionId)),
      settled<Sealed | undefined>(items.get([sessionId, -1])),
    ]);
    if (!live(row) || kept?.owner !== owner || kept.protocol !== PROTOCOL_VERSION || !restorable(kept)) return;
    const { seq, start, len, earlier } = kept;
    reserve(kept.bytes);
    if (!live()) return;
    if (tail) {
      void cipher.read<Item[]>(tailKey(start, seq, len), tail).then(preview).catch(() => {});
    }
    // A replacement removes every previous page. Detect stray records with
    // one extra block beyond the pages and at most one detached row per item.
    const range = itemsFrom(sessionId, 0);
    const retained = len - start;
    const maxBlocks = Math.ceil(retained / PAGE_SIZE) + retained;
    const [records, index] = await Promise.all([
      settled<Block[]>(items.getAll(range, maxBlocks + 1)), pageIndex(cipher, kept),
    ]);
    if (!live() || !index || records.length > maxBlocks) return;
    const { ids, observed } = index;
    const list: Page = [];
    const decoded = await batches(records, ({ slot, large, data }) =>
      cipher.read<Item | Page>(snapshotKey(start, large ? "row:" + slot : slot), data), live);
    for (const [i, record] of decoded.entries()) {
      const { slot, data } = records[i];
      if (Array.isArray(record)) {
        if (slot !== start + list.length || record.length !== Math.min(PAGE_SIZE, len - slot) ||
            pageId(data) !== ids[list.length / PAGE_SIZE]) return;
        list.push(...record);
      } else {
        const index = slot - start;
        if (index < 0 || index >= list.length || record.ord !== slot || list[index] !== record.seq) return;
        list[index] = record;
      }
    }
    // An absent page or detached row invalidates the cursor too.
    if (retained !== list.length ||
        !list.every((item, index): item is Item =>
          typeof item !== "number" && item.ord === start + index && item.seq <= seq)) return;
    if (live()) return { seq, start, items: list, earlier, observed };
  } catch {
    return undefined;
  }
}

export type CacheWrite = "saved" | "missing" | "newer" | "failed";

async function preparePage(
  cipher: Cipher, start: number, slot: number, size: number, edits: Map<number, Item>, old?: Block,
) {
  const key = snapshotKey(start, slot);
  const rows = old ? await cipher.read<Page>(key, old.data).catch(() => undefined) : [];
  if (!rows) return;
  const detached: Item[] = [];
  const removed: number[] = [];
  for (let i = 0; i < size; i++) {
    const item = edits.get(slot + i);
    if (!item) {
      const row = rows[i];
      if (typeof row !== "number" && row?.ord !== slot + i) return;
    } else if (itemSize(item) > INLINE_BYTES) {
      detached.push(item);
      rows[i] = item.seq;
    } else {
      if (typeof rows[i] === "number") removed.push(item.ord);
      rows[i] = item;
    }
  }
  rows.length = size;
  return { block: { slot, data: await cipher.write(key, rows) }, detached, removed };
}

/** Commit [start, len) and its confirmed cursor together. Changes use absolute
 * ordinals and either cover the suffix or edit a base with the same start. */
export async function writeSession(
  sessionId: string, owner: string, seq: number, len: number, bytes: number, changed: Item[], base: number,
  preview?: Item[], start = 0, earlier?: number, observed?: ObservedTurn,
): Promise<CacheWrite> {
  const expected = lifetime(sessionId);
  const snapshot = { start, len, seq, earlier, bytes };
  if (expected < 0 || !restorable(snapshot)) return "failed";
  const revision = historyRevision(sessionId);
  const full = changed.length === len - start;
  const pageAt = (ord: number) => ord - (ord - start) % PAGE_SIZE;
  const generation = epoch;
  for (let attempt = 0; attempt < 2; attempt++) {
    let tx: IDBTransaction | undefined;
    try {
      const [db, cipher] = await Promise.all([database(), codec(owner, sessionId)]);
      const before = db.transaction([SESSIONS, ITEMS]);
      const source = before.objectStore(ITEMS);
      const kept = await settled<Kept | undefined>(before.objectStore(SESSIONS).get(sessionId));
      const same = kept?.owner === owner && kept.protocol === PROTOCOL_VERSION && restorable(kept);
      if (same && (kept.seq > seq || (kept.seq === seq && kept.len < len))) {
        if (await pageIndex(cipher, kept)) return "newer";
        if (!full) return "missing";
      }
      let previousEnd = start;
      if (!full) {
        if (!same || kept.seq !== base || kept.start !== start) return "missing";
        previousEnd = kept.len;
      }
      const pages = new Map<number, Map<number, Item>>();
      let added = 0;
      for (const item of changed) {
        if (!Number.isSafeInteger(item.ord) || item.ord < start || item.ord >= len ||
            !Number.isSafeInteger(item.seq) || item.seq < 0 || item.seq > seq) return "failed";
        const first = pageAt(item.ord);
        let page = pages.get(first);
        if (!page) pages.set(first, page = new Map());
        if (page.has(item.ord)) return "failed";
        page.set(item.ord, item);
        if (item.ord >= previousEnd) added++;
      }
      // A delta can skip unchanged pages but never a whole page of new rows.
      if (added < len - previousEnd) return "missing";
      const last = pageAt(len);
      if (len < previousEnd && last < len && !pages.has(last)) pages.set(last, new Map());
      const reads = await Promise.all([...pages].map(async ([slot, edits]) => ({
        slot, edits, old: slot >= previousEnd ? undefined :
          await settled<Block | undefined>(source.get([sessionId, slot])),
      })));
      const ids = full ? [] : kept && (await pageIndex(cipher, kept))?.ids;
      if (!ids) return "missing";
      for (const { slot, old } of reads) {
        if (slot < previousEnd && (!old || pageId(old.data) !== ids[(slot - start) / PAGE_SIZE])) return "missing";
      }
      const ready = await batches(reads, ({ slot, edits, old }) =>
        preparePage(cipher, start, slot, Math.min(PAGE_SIZE, len - slot), edits, old));
      if (!ready.every((page) => page !== undefined)) return "missing";
      const detached = await batches(ready.flatMap((page) => page.detached), async (item) => ({
        slot: item.ord, large: true, data: await cipher.write(snapshotKey(start, "row:" + item.ord), item),
      }));
      ids.length = Math.ceil((len - start) / PAGE_SIZE);
      for (const { block } of ready) ids[(block.slot - start) / PAGE_SIZE] = pageId(block.data);
      const [sealed, tail] = await Promise.all([
        cipher.write(pageKey(snapshot), { ids, observed } satisfies PageIndex),
        preview?.length ? cipher.write(tailKey(start, seq, len), preview) : undefined,
      ]);
      // Encryption runs outside IndexedDB. Recheck the lifetime and the
      // exact base before publishing the cursor and its pages together.
      if (generation !== epoch || retiring) return "failed";
      tx = db.transaction([SESSIONS, ITEMS, LIFETIMES], "readwrite");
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
      for (const { block, removed } of ready) {
        items.put(block, [sessionId, block.slot]);
        for (const ord of removed) items.delete([sessionId, ord, 1]);
      }
      for (const row of detached) items.put(row, [sessionId, row.slot, 1]);
      sessions.put({
        protocol: PROTOCOL_VERSION, id: sessionId, owner, ...snapshot, pages: sealed, at: Date.now(),
      } satisfies Kept);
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
    const transaction = db.transaction([SESSIONS, ITEMS, ASSETS, SIZES], "readwrite");
    const sessions = transaction.objectStore(SESSIONS);
    const [all, assets] = await Promise.all([
      settled<Kept[]>(sessions.getAll()),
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
    const limit = pressure ? Math.min(SESSIONS_KEPT, Math.floor(all.length / 2)) : SESSIONS_KEPT;
    let bytes = BYTES_KEPT;
    let count = 0;
    for (const { id, bytes: size } of all.sort((a, b) => b.at - a.at)) {
      if (count < limit && keep(id) && Number.isSafeInteger(size) && size >= 0 && size <= bytes) {
        bytes -= size;
        count++;
      } else {
        sessions.delete(id);
        transaction.objectStore(ITEMS).delete(itemsFrom(id, -1));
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
  const tx = db.transaction([LISTS, SESSIONS, SIZES]);
  const [lists, kept, files] = await Promise.all([
    settled<Sealed[]>(tx.objectStore(LISTS).getAll()),
    settled<Kept[]>(tx.objectStore(SESSIONS).getAll()),
    settled<AssetSize[]>(tx.objectStore(SIZES).getAll()),
  ]);
  const sum = (rows: { bytes: number }[]) => rows.reduce((n, row) => n + row.bytes, 0);
  return { history: lists.reduce((n, row) => n + row.byteLength, 0) + sum(kept), assets: sum(files) };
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
