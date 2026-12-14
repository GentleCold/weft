// The messages on their way to a machine: sent here, and not yet known to
// have arrived. Each has a key the daemon gives back as the id of the
// message it becomes, so a message that never arrived can be sent again
// without being taken twice. They are kept on the device, so one written
// while a machine was out of reach still goes out after the app was closed.

import { createStore } from "solid-js";

import type { Attachment } from "../proto";
import { profileKey } from "./pairing";

export interface Outgoing {
  key: string;
  interrupt_turn?: string;
  failed?: string;
  sessionId: string;
  text: string;
  attachments: Attachment[];
  /** True once it has waited long enough to be worth showing: most arrive
   *  before anyone could read that they are on their way. */
  shown: boolean;
}

const STORAGE_KEY = profileKey("weft.outbox");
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

function put(next: Outgoing[], required = false): boolean {
  try {
    if (next.length > 0) localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    if (required) return false;
  }
  list = next;
  setOutbox((draft) => {
    draft.list = next.map((outgoing) => ({ ...outgoing }));
  });
  return true;
}

/** Takes a message for a session; `waits` when it is known not to go out
 *  right now. */
export function hold(
  sessionId: string, text: string, attachments: Attachment[], waits: boolean, interrupt_turn?: string,
): Outgoing | undefined {
  const key = `p-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  const outgoing: Outgoing = { key, sessionId, text, attachments, interrupt_turn, shown: waits };
  if (!put([...list, outgoing], true)) return;
  if (!waits) window.setTimeout(() => show(key), SHOW_AFTER);
  return outgoing;
}

function show(key: string): void {
  if (list.some((outgoing) => outgoing.key === key && !outgoing.shown)) {
    put(list.map((outgoing) => (outgoing.key === key ? { ...outgoing, shown: true } : outgoing)));
  }
}

export function refused(key: string, failed: string): void {
  put(list.map((entry) => entry.key === key ? { ...entry, failed, shown: true } : entry));
}

export function retryOutgoing(key: string): Outgoing | undefined {
  const old = list.find((entry) => entry.key === key);
  if (!old?.failed) return;
  const next = { ...old, failed: undefined, interrupt_turn: undefined };
  if (put(list.map((entry) => entry === old ? next : entry), true)) return next;
}

export function messageCopy(entry: Outgoing): string {
  return [entry.text, ...entry.attachments.map((file) => file.path)].join("\n");
}

export function release(key: string): Outgoing | undefined {
  const found = list.find((outgoing) => outgoing.key === key);
  if (found) put(list.filter((outgoing) => outgoing !== found));
  return found;
}

/** The messages of a session that are on their way, oldest first. */
export function outgoingOf(sessionId: string): Outgoing[] {
  return list.filter((outgoing) => outgoing.sessionId === sessionId);
}
