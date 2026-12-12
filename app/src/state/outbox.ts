// The messages on their way to a machine: sent here, and not yet known to
// have arrived. Each has a key the daemon gives back as the id of the
// message it becomes, so a message that never arrived can be sent again
// without being taken twice. They are kept on the device, so one written
// while a machine was out of reach still goes out after the app was closed.

import { createStore } from "solid-js";

import type { Attachment } from "../proto";

export interface Outgoing {
  key: string;
  sessionId: string;
  text: string;
  attachments: Attachment[];
  /** True once it has waited long enough to be worth showing: most arrive
   *  before anyone could read that they are on their way. */
  shown: boolean;
}

const STORAGE_KEY = "weft.outbox";
/** A message that has not arrived after this long shows as waiting. */
const SHOW_AFTER = 700;

function kept(): Outgoing[] {
  try {
    const list = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]") as Outgoing[];
    // What waited through a restart has waited long enough.
    return list.map((outgoing) => ({ ...outgoing, shown: true }));
  } catch {
    return [];
  }
}

export const [outbox, setOutbox] = createStore<{ list: Outgoing[] }>({ list: kept() });

/** The messages as they stand, outside the store: what was just added is in
 *  the store only a moment later. */
let list: Outgoing[] = kept();

function put(next: Outgoing[]): void {
  list = next;
  setOutbox((draft) => {
    draft.list = next.map((outgoing) => ({ ...outgoing }));
  });
  try {
    if (next.length > 0) localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Not kept through a restart, then.
  }
}

/** Takes a message for a session; `waits` when it is known not to go out
 *  right now. */
export function hold(sessionId: string, text: string, attachments: Attachment[], waits: boolean): Outgoing {
  const key = `p-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  const outgoing: Outgoing = { key, sessionId, text, attachments, shown: waits };
  put([...list, outgoing]);
  if (!waits) window.setTimeout(() => show(key), SHOW_AFTER);
  return outgoing;
}

function show(key: string): void {
  if (list.some((outgoing) => outgoing.key === key && !outgoing.shown)) {
    put(list.map((outgoing) => (outgoing.key === key ? { ...outgoing, shown: true } : outgoing)));
  }
}

/** Lets go of the message with this key: it arrived, was refused or was
 *  taken back. Returns it, if it was held. */
export function release(key: string): Outgoing | undefined {
  const found = list.find((outgoing) => outgoing.key === key);
  if (found) put(list.filter((outgoing) => outgoing !== found));
  return found;
}

/** The messages of a session that are on their way, oldest first. */
export function outgoingOf(sessionId: string): Outgoing[] {
  return list.filter((outgoing) => outgoing.sessionId === sessionId);
}

/** Lets go of every message: the device leaves its hub. */
export function emptyOutbox(): void {
  put([]);
}
