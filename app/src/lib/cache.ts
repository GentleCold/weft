// What this device keeps of its hub between runs, in IndexedDB: the hub's
// lists as last seen, and the items of the sessions that were opened here.
// With them the app shows what it knew at once and asks only for what came
// after. The cache is a convenience: where it cannot be read or written
// (a private window, a full disk) everything is asked for anew.

import type { Item } from "../proto";
import { profileKey } from "../state/pairing";

const NAME = profileKey("weft");
const VERSION = 1;
/** One record: the hub's lists. */
const LISTS = "lists";
/** A session's `Kept`, by session id. */
const SESSIONS = "sessions";
/** A session's items, by session id and position. */
const ITEMS = "items";
/** The sessions kept: the ones opened longest ago make room. */
const SESSIONS_KEPT = 60;

/** How far a session is kept. */
interface Kept {
  owner: string;
  id: string;
  /** The highest item version among the kept items. */
  seq: number;
  len?: number;
  /** When it was last written, in ms. */
  at: number;
}

let opening: Promise<IDBDatabase> | undefined;

function database(): Promise<IDBDatabase> {
  opening ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(NAME, VERSION);
    request.onupgradeneeded = () => {
      const made = request.result;
      made.createObjectStore(LISTS);
      made.createObjectStore(SESSIONS, { keyPath: "id" });
      made.createObjectStore(ITEMS);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("blocked"));
  });
  return opening;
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
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
}

/** The keys of a session's items from position `from` on. */
const itemsFrom = (sessionId: string, from: number) => IDBKeyRange.bound([sessionId, from], [sessionId, Infinity]);

/** The hub's lists as last kept, if any. */
export async function readLists<T>(): Promise<T | undefined> {
  try {
    const db = await database();
    return await settled<T | undefined>(db.transaction(LISTS).objectStore(LISTS).get(0));
  } catch {
    return undefined;
  }
}

export async function writeLists(lists: unknown): Promise<void> {
  try {
    const db = await database();
    db.transaction(LISTS, "readwrite").objectStore(LISTS).put(lists, 0);
  } catch {
    // Not kept: the hub sends them again.
  }
}

/** Read only the small index. Never fetch an unvisited conversation speculatively. */
export async function recentSessions(): Promise<Kept[]> {
  try {
    const db = await database();
    const all = await settled<Kept[]>(db.transaction(SESSIONS).objectStore(SESSIONS).getAll());
    return all.filter(({ seq, len }) => seq && len && len <= 2048).sort((a, b) => b.at - a.at);
  } catch {
    return [];
  }
}

/** A session's items as last kept, in order, and the version they reach. */
export async function readSession(sessionId: string, owner: string): Promise<{ seq: number; items: Item[] } | undefined> {
  try {
    const db = await database();
    const transaction = db.transaction([SESSIONS, ITEMS]);
    const kept = settled<Kept | undefined>(transaction.objectStore(SESSIONS).get(sessionId));
    const items = settled<Item[]>(transaction.objectStore(ITEMS).getAll(itemsFrom(sessionId, 0)));
    const [found, list] = await Promise.all([kept, items]);
    // Items without a gap, or nothing: a hole would show as a wrong session.
    if (found?.owner !== owner || (found.len !== undefined && found.len !== list.length) ||
        list.some((item, index) => item.ord !== index)) return undefined;
    return { seq: found.seq, items: list };
  } catch {
    return undefined;
  }
}

/** Keeps a session level with what is shown: `changed` are the items that
 *  are new or different, `len` is how many the session has, and `seq` the
 *  version all of them reach. One transaction, so a kept session is never
 *  half of one state and half of another. */
export async function writeSession(sessionId: string, owner: string, seq: number, len: number, changed: Item[]): Promise<void> {
  try {
    const db = await database();
    const transaction = db.transaction([SESSIONS, ITEMS], "readwrite");
    const items = transaction.objectStore(ITEMS);
    items.delete(itemsFrom(sessionId, len));
    for (const item of changed) items.put(item, [sessionId, item.ord]);
    transaction.objectStore(SESSIONS).put({ id: sessionId, owner, seq, len, at: Date.now() } satisfies Kept);
    await finished(transaction);
  } catch {
    // Not kept: the next open asks for more.
  }
}

/** Forgets the sessions `keep` says no to, and the ones written longest ago
 *  beyond what is kept. */
export async function pruneSessions(keep: (sessionId: string) => boolean): Promise<void> {
  try {
    const db = await database();
    const transaction = db.transaction([SESSIONS, ITEMS], "readwrite");
    const sessions = transaction.objectStore(SESSIONS);
    const all = await settled<Kept[]>(sessions.getAll());
    const newest = all.sort((a, b) => b.at - a.at);
    newest.forEach(({ id }, index) => {
      if (index < SESSIONS_KEPT && keep(id)) return;
      sessions.delete(id);
      transaction.objectStore(ITEMS).delete(itemsFrom(id, 0));
    });
    await finished(transaction);
  } catch {
    // Kept a while longer.
  }
}

/** Forgets everything: the device leaves its hub. */
export async function clearCache(): Promise<void> {
  const db = await database();
  const transaction = db.transaction([LISTS, SESSIONS, ITEMS], "readwrite");
  for (const name of [LISTS, SESSIONS, ITEMS]) transaction.objectStore(name).clear();
  await finished(transaction);
}
