// The messages on their way to a machine: sent here, and not yet known to
// have arrived. Each has a key the daemon gives back as the id of the
// message it becomes, so a message that never arrived can be sent again
// without being taken twice. They are kept on the device, so one written
// while a machine was out of reach still goes out after the app was closed.

import { createStore } from "solid-js";

import type { Attachment, DaemonToClient } from "../proto";
import { profileKey } from "./pairing";

export interface Outgoing {
  key: string;
  interrupt_turn?: string;
  posted: boolean;
  failed?: boolean;
  withdrawalFailed?: boolean;
  sessionId: string;
  machineId?: string;
  missingUpload?: boolean;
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
    return list.map((entry) => {
      const posted = entry.posted !== false || !!entry.failed;
      return { ...entry, posted, failed: posted || entry.missingUpload, shown: true };
    });
  } catch {
    return [];
  }
}

/** The messages as they stand, outside the store: what was just added is in
 *  the store only a moment later. */
let list: Outgoing[] = kept();
export const [outbox, setOutbox] = createStore<{ list: Outgoing[] }>({ list: list.slice() });

function put(next: Outgoing[], required = false): boolean {
  try {
    if (next.length > 0) {
      const stored = next.map(({ shown, failed, withdrawalFailed, ...entry }) => entry);
      localStorage.setItem(STORAGE_KEY, JSON.stringify(stored));
    } else localStorage.removeItem(STORAGE_KEY);
  } catch {
    if (required) return false;
  }
  display(next);
  return true;
}

function display(next: Outgoing[]): void {
  list = next;
  setOutbox((draft) => {
    draft.list = next.map((outgoing) => ({ ...outgoing }));
  });
}

/** Takes a message for a session; `waits` when it is known not to go out
 *  right now. */
export function hold(
  sessionId: string, text: string, attachments: Attachment[], waits: boolean, machineId?: string, interrupt_turn?: string,
): Outgoing | undefined {
  const key = `p-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  const outgoing: Outgoing = { key, sessionId, machineId, text, attachments, interrupt_turn, posted: !waits, shown: waits };
  if (!put([...list, outgoing], true)) return;
  if (!waits) window.setTimeout(() => show(key), SHOW_AFTER);
  return outgoing;
}

function show(key: string): void {
  if (list.some((outgoing) => outgoing.key === key && !outgoing.shown)) {
    display(list.map((outgoing) => (outgoing.key === key ? { ...outgoing, shown: true } : outgoing)));
  }
}

export function refused(key: string): void {
  display(list.map((entry) => entry.key === key ? { ...entry, failed: true, shown: true } : entry));
}

// Restores keep upload filenames, including their random identifier.
// Never send an old machine's absolute path, or match by display name.
export function restoreUploads(machineId: string, opened: Extract<DaemonToClient, { type: "opened" }>): void {
  const moving = (entry: Outgoing) => entry.sessionId === opened.session_id && entry.attachments.length &&
    entry.machineId !== machineId;
  if (!list.some(moving)) return;
  const key = (file: Attachment) => file.path.split(/[\\/]/).pop();
  const found = new Map<string | undefined, Attachment>();
  const add = (file: Attachment) => found.set(key(file), file);
  opened.draft_files.forEach(add);
  for (const entry of opened.queue) entry.attachments.forEach(add);
  for (const item of opened.items) if (item.body.kind === "user") item.body.attachments.forEach(add);
  put(list.map((entry) => {
    if (!moving(entry)) return entry;
    let missing = false;
    const attachments = entry.attachments.map((file) => {
      const saved = found.get(key(file));
      if (saved && saved.size === file.size && saved.name === file.name) return { ...file, path: saved.path };
      missing = true;
      return file;
    });
    if (missing) return { ...entry, shown: true, failed: true, missingUpload: true };
    return { ...entry, machineId, attachments, missingUpload: false };
  }));
}

export function markPosted(key: string, machineId?: string): Outgoing | undefined {
  const old = list.find((entry) => entry.key === key);
  if (!old || old.missingUpload || (old.attachments.length && old.machineId !== machineId)) return;
  if (old.posted && !old.failed) return old;
  const next = { ...old, posted: true, failed: false, withdrawalFailed: false, interrupt_turn: old.failed ? undefined : old.interrupt_turn };
  if (put(list.map((entry) => entry === old ? next : entry), true)) return next;
}

export function messageCopy(entry: Pick<Outgoing, "text" | "attachments">): string {
  let text = entry.text;
  for (const file of entry.attachments) {
    const label = `【${file.name}】`;
    if (file.marker && text.includes(file.marker)) text = text.replaceAll(file.marker, () => label);
    else text += label;
  }
  return text;
}

export function withdraw(key: string): void {
  if (!list.some((entry) => entry.key === key)) return;
  if (put(list.filter((entry) => entry.key !== key), true)) return;
  const paused = list.map((entry) => entry.key === key
    ? { ...entry, posted: true, failed: true, shown: true, withdrawalFailed: true } : entry);
  put(paused);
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
