// The messages on their way to a machine: sent here, and not yet known to
// have arrived. Each has a key the daemon gives back as the id of the
// message it becomes, so a message that never arrived can be sent again
// without being taken twice. They are kept on the device, so one written
// while a machine was out of reach still goes out after the app was closed.

import { createStore } from "solid-js";

import { uploadId } from "../lib/paths";
import { goalAction } from "../lib/commands";
import { messageFile, savedMessages, writeMessage } from "../lib/cache";
import { open, openBytes, seal, sealBytes } from "../lib/credentials";

import type { Attachment, Cli, Effort, Item, PromptIntent, Queued, ThreadLink } from "../proto";
import { profileKey } from "./pairing";

export type CrossReference = Omit<ThreadLink, "scope"> & { marker: string };

export interface Outgoing {
  key: string;
  revision: number;
  created: number;
  draft?: string[];
  during?: PromptIntent;
  review?: boolean;
  notify?: Record<string, string>;
  remote?: CrossReference[];
  effort?: Effort;
  posted: boolean;
  failed?: boolean;
  withdrawalFailed?: boolean;
  sessionId: string;
  runId: string;
  archiveSeen?: number;
  machineId?: string;
  missingUpload?: boolean;
  /** Local uploads not yet referenced by a durable draft. */
  local?: string[];
  uploaded?: number;
  moved?: boolean;
  text: string;
  attachments: Attachment[];
  /** True once it has waited long enough to be worth showing: most arrive
   *  before anyone could read that they are on their way. */
  shown: boolean;
}

const context = (key: string) => profileKey("weft.outgoing") + "." + key;
// A failed commit can leave the original (unsent) record in IndexedDB.
// A separate one-bit permission is consumed before attempting that write.
const pending = (key: string) => profileKey("weft.unsent." + key);
const SHOW_AFTER = 700;
let list: Outgoing[] = [];
let sequence = 0;
export const [outbox, setOutbox] = createStore<{ list: Outgoing[] }>({ list: [] });
const channel = typeof BroadcastChannel === "function" ? new BroadcastChannel(profileKey("weft.receipts")) : undefined;
if (channel) channel.onmessage = ({ data }) => remove(data);

// One-time storage upgrade. A pending message may have reached its
// destination already. Preserve its id but never resume an interrupt or
// assume that an old draft authorizes a send.
async function protectQueue() {
  const name = profileKey("weft.outbox");
  if (!localStorage.getItem(name)) return;
  const move = async () => {
    const source = localStorage.getItem(name);
    if (!source) return;
    const entries: Outgoing[] = JSON.parse(source);
    if (!Array.isArray(entries)) throw new Error("invalid queue");
    const start = Date.now() * 1000 - entries.length;
    for (const [index, entry] of entries.entries()) {
      const { key, sessionId, machineId, text, attachments, missingUpload } = entry;
      if (typeof key !== "string" || !key.startsWith("p-") || typeof sessionId !== "string" ||
          typeof text !== "string" || !Array.isArray(attachments)) throw new Error("invalid message");
      const saved = await save({ key, sessionId, machineId, text, attachments, missingUpload,
        revision: 1, runId: sessionId, created: start + index, posted: true, shown: true });
      if (!saved) {
        // A restart can fall between committing the ciphertext and
        // removing the original. Verify the existing record before cleanup.
        const existing = (await savedMessages()).find((item) => item.key === key);
        const copy = existing && JSON.parse(await open(context(key), existing.sealed));
        if (!copy || copy.sessionId !== sessionId || copy.text !== text ||
            JSON.stringify(copy.attachments) !== JSON.stringify(attachments)) throw new Error("message changed");
      }
    }
    if (localStorage.getItem(name) !== source) throw new Error("queue changed");
    localStorage.removeItem(name);
  };
  if (navigator.locks) await navigator.locks.request(name, move);
  else await move();
}

export async function restoreOutbox() {
  let failed = false;
  await protectQueue().catch(() => { failed = true; });
  const records = await savedMessages();
  const stored: Outgoing[] = [];
  for (const { key, revision, sealed } of records) {
    try {
      const item: Outgoing = JSON.parse(await open(context(key), sealed));
      if (item.key !== key || item.revision !== revision) throw new Error("changed message");
      const failed = item.review || item.posted || !localStorage.getItem(pending(key));
      stored.push({ ...item, failed, shown: true });
    } catch { failed = true; }
  }
  display(stored.sort((a, b) => a.created - b.created));
  if (failed) throw new Error("unreadable messages");
}

const fileContext = (key: string, marker: string) => JSON.stringify([context(key), marker]);

async function save(message: Outgoing, local?: Map<string, File>): Promise<boolean> {
  const { key, revision } = message;
  const sealed = await seal(context(key), JSON.stringify(message));
  const files: Uint8Array<ArrayBuffer>[] = [];
  if (local) for (const [marker, file] of local) {
    files.push(await sealBytes(fileContext(key, marker), await file.arrayBuffer()));
  }
  return writeMessage(key, revision - 1, sealed, files);
}

function display(next: Outgoing[]): void {
  list = next;
  setOutbox((draft) => {
    draft.list = next.map((outgoing) => ({ ...outgoing }));
  });
}

/** Takes a message for a session; `waits` when it is known not to go out
 *  right now. */
export async function hold(
  message: Pick<Outgoing, "sessionId" | "runId" | "archiveSeen" | "text" | "attachments" | "machineId" |
    "during" | "draft" | "effort" | "notify" | "remote" | "review">,
  waits: boolean, local?: Map<string, File>, uploaded?: number,
): Promise<Outgoing | undefined> {
  const key = "p-" + crypto.randomUUID();
  const created = Date.now() * 1000 + sequence++ % 1000;
  const outgoing: Outgoing = { ...message, key, revision: 1, created, posted: false,
    failed: message.review, shown: waits || !!message.review };
  if (local?.size) Object.assign(outgoing, { local: [...local.keys()], uploaded });
  if (!await save(outgoing, local).catch(() => false)) return;
  try { if (!message.review) localStorage.setItem(pending(key), "1"); }
  catch { /* An interrupted send will require confirmation on this device. */ }
  display([...list, outgoing]);
  if (!waits) window.setTimeout(() => show(key), SHOW_AFTER);
  return outgoing;
}

// Unreferenced uploads can be cleaned up on a daemon restart. A retry
// can safely upload the bytes again under the same prompt id.
export async function refreshUploads(entry: Outgoing, upload: (file: File) => Promise<Attachment>) {
  const { key, local, attachments } = entry;
  if (!local) return;
  const fresh = attachments.slice();
  for (const [index, marker] of local.entries()) {
    const at = fresh.findIndex((a) => a.marker === marker);
    const data = await messageFile(key, index);
    if (at < 0 || !data) throw new Error("missing attachment");
    const bytes = await openBytes(fileContext(key, marker), data);
    const file = new File([bytes], fresh[at].name, { type: fresh[at].mime });
    fresh[at] = { ...await upload(file), marker };
  }
  entry.attachments = fresh;
}

function show(key: string): void {
  if (list.some((outgoing) => outgoing.key === key && !outgoing.shown)) {
    display(list.map((outgoing) => (outgoing.key === key ? { ...outgoing, shown: true } : outgoing)));
  }
}

// Apply a group of receipts or queue entries in one outbox update.
type Keys = string | { has(key: string): boolean };
const includesKey = (keys: Keys, key: string) => typeof keys === "string" ? keys === key : keys.has(key);

export function refused(keys: Keys): void {
  display(list.map((entry) => {
    if (!includesKey(keys, entry.key)) return entry;
    localStorage.removeItem(pending(entry.key));
    return { ...entry, failed: true, shown: true };
  }));
}

// Restores preserve each upload’s random identifier, independent of its extension.
// Never send an old machine's absolute path, or match by display name.
export async function restoreUploads(
  machineId: string,
  opened: { session_id: string; items: Item[]; len: number; draft_files: Attachment[]; queue: Iterable<Queued> },
  cache?: { start: number; turns: readonly number[]; items: readonly Item[] },
  lookup?: (ids: string[]) => Promise<Attachment[] | undefined>,
  current?: () => boolean,
): Promise<void> {
  const moving = (entry: Outgoing) => entry.sessionId === opened.session_id && entry.machineId !== machineId;
  const candidates = new Set(list.filter(moving));
  if (!candidates.size) return;
  const found = new Map<string, Attachment>();
  const add = (file: Attachment) => {
    const id = uploadId(file.path);
    if (id) found.set(id, file);
  };
  opened.draft_files.forEach(add);
  for (const entry of opened.queue) entry.attachments.forEach(add);
  // A restart before manual confirmation may bring only a delta. Older
  // uploads still belong to the destination's cached, uncut turns.
  if (cache && opened.items.length < opened.len) {
    const replaced = new Set(opened.items.map((item) => item.ord));
    for (const ord of cache.turns) {
      if (ord >= opened.len || replaced.has(ord)) continue;
      const body = cache.items[ord - cache.start]?.body;
      if (body?.kind === "user") body.attachments.forEach(add);
    }
  }
  for (const item of opened.items) if (item.body.kind === "user") item.body.attachments.forEach(add);
  const local = (entry: Outgoing, file: Attachment) => file.marker && entry.local?.includes(file.marker);
  if (lookup) {
    const missing = new Set<string>();
    for (const entry of candidates) {
      for (const file of entry.attachments) {
        const id = uploadId(file.path);
        if (id && !found.has(id) && !local(entry, file)) missing.add(id);
      }
    }
    if (missing.size) {
      const earlier = await lookup([...missing]);
      if (!earlier || current && !current()) return;
      earlier.forEach(add);
    }
  }
  display(list.map((entry) => {
    if (!candidates.has(entry)) return entry;
    let missing = false;
    const attachments = entry.attachments.map((file) => {
      // A confirmed resend uploads durable local bytes under a new path.
      if (local(entry, file)) return file;
      const id = uploadId(file.path);
      const saved = id && found.get(id);
      if (saved && saved.size === file.size && saved.name === file.name) return { ...file, path: saved.path };
      missing = true;
      return file;
    });
    if (missing) return { ...entry, shown: true, failed: true, missingUpload: true };
    return { ...entry, machineId, attachments, shown: true, moved: true, failed: true, missingUpload: false };
  }));
}

export function planPost(
  key: string, machineId: string, confirmed: boolean, draftBase?: string, current?: PromptIntent, cli: Cli = "codex",
): Outgoing | undefined {
  const old = list.find((entry) => entry.key === key);
  if (!old || old.missingUpload || old.machineId !== machineId || (old.moved || old.failed || old.review) && !confirmed) return;
  if (old.posted && !old.failed) return;
  return { ...old, revision: old.revision + 1, posted: true, failed: false, review: false, moved: false, withdrawalFailed: false,
    // Consume an unchanged shared draft even when a stale interrupt is retried as a prompt.
    draft: confirmed && (old.moved || draftBase === undefined || !old.draft?.includes(draftBase)) ? undefined : old.draft,
    // Only a manual resend can follow a rewind. A goal control remains
    // bound to the native goal the user originally saw.
    during: confirmed && (cli !== "codex" || old.attachments.length || !goalAction(old.text)) ? current : old.during };
}

export async function markPosted(next: Outgoing): Promise<boolean> {
  const { key, machineId } = next;
  let changed: boolean;
  try {
    localStorage.removeItem(pending(key));
    changed = await save(next);
  } catch {
    refused(key);
    throw new Error("cannot save outgoing message");
  }
  if (!changed) { remove(key); return false; }
  const now = list.find((entry) => entry.key === key);
  if (now?.revision !== next.revision - 1 || now.machineId !== machineId || now.missingUpload) return false;
  display(list.map((entry) => entry === now ? { ...next, shown: now.shown } : entry));
  return true;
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

function remove(key: string): void {
  localStorage.removeItem(pending(key));
  if (list.some((item) => item.key === key)) display(list.filter((item) => item.key !== key));
}

export async function withdraw(key: string, posted: boolean) {
  const old = list.find((item) => item.key === key && item.posted === posted);
  if (!old) return;
  if (await writeMessage(key, old.revision).catch(() => false)) {
    remove(key);
    channel?.postMessage(key);
  } else {
    display(list.map((entry) => entry.key === key
      ? { ...entry, failed: true, shown: true, withdrawalFailed: true } : entry));
  }
}

export function release(sessionId: string, keys: Keys, machineId?: string, checked?: Set<string>) {
  if (!list.length) return;
  const matches = (entry: Outgoing) => entry.sessionId === sessionId && includesKey(keys, entry.key) &&
    (machineId === undefined || entry.machineId === machineId || entry.posted && checked?.has(entry.key));
  const retired = list.filter(matches);
  if (!retired.length) return;
  display(list.filter((entry) => !matches(entry)));
  for (const { key } of retired) {
    localStorage.removeItem(pending(key));
    channel?.postMessage(key);
    void writeMessage(key).catch(() => {});
  }
}

/** The messages of a session that are on their way, oldest first. */
export function outgoingOf(sessionId: string): Outgoing[] {
  return list.filter((outgoing) => outgoing.sessionId === sessionId);
}

// A previous failure can still have a durable receipt. Check unresolved
// sends first, then acknowledged rows awaiting replay and older failures.
// A replacement machine may have the receipt of an earlier send. Check
// only the opaque ID, leaving the message bound to its original owner.
export function receiptKeys(session: string, machine: string, confirmed: readonly { key: string }[] = []) {
  const sending: string[] = [];
  const failed: string[] = [];
  for (const entry of list) {
    if (entry.sessionId !== session || !entry.posted) continue;
    (entry.failed || entry.machineId !== machine ? failed : sending).push(entry.key);
  }
  return sending.concat(confirmed.map((entry) => entry.key), failed);
}
