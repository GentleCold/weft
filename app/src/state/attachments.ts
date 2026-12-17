import { escapeHtml } from "../lib/html";
import { writeText } from "../lib/clipboard";
import { createEffect, createRoot, createStore, untrack } from "solid-js";

import type { Editor } from "../lib/editor";
import { reasonOf } from "../lib/format";
import { byId } from "../lib/list";
import { UPLOAD_LIMIT, type Attachment } from "../proto";
import { t } from "../strings";
import { uploadId } from "../lib/paths";
import { loadUpload, type UploadRef } from "./edits";
import { fileOf, keepFile } from "./files";
import { hub, sessionOf, targetOf } from "./hub";
import { draftMachine, resumeDraft, upload } from "./sessions";

export interface Pending {
  key: number;
  marker: string;
  sessionId: string;
  file: File | null;
  /** For a picture, an address an `img` can show. */
  url: string | null;
  /** Where the machine keeps the file, once it has it. */
  attachment: Attachment | null;
  /** Why the machine does not have it. Empty while the file is on its way or there. */
  problem: string;
  progress?: number;
  uploaded?: number;
  missingName?: string;
  source?: Attachment;
  stored?: UploadRef;
  loading?: Promise<File | undefined>;
}

const [pending, setPending] = createStore<Record<string, Pending[]>>({});
const NONE: Pending[] = [];
let count = Date.now();

const CLIP_TYPE = "application/x-weft-attachments";
type FilePart = Pick<Pending, "file" | "attachment" | "missingName" | "loading" | "stored">;
type CopyPart = string | FilePart;
let clip: { id: string; machine: string; parts: CopyPart[]; linewise: boolean } | undefined;

function markerFor(name: string, key: number): string {
  return `【${(name || "file").replace(/[\r\n【】]/g, " ")} · ${key}】`;
}

export type Message = { text: string; attachments: Attachment[] };

/** Old CLI imports can have files without inline markers. */
export function inlineMessage(message: Message): Message {
  let text = message.text;
  const attachments = message.attachments.map((file) => {
    if (file.marker && text.includes(file.marker)) return { ...file };
    const marker = markerFor(file.name, ++count);
    text += marker;
    return { ...file, marker };
  });
  return { text, attachments };
}

/** Use the same private clipboard format as Ctrl+C. The system clipboard
 * contains only a random lookup key and the public text, never file paths. */
export async function copySent(sessionId: string, message: Message) {
  if (!message.attachments.length) return writeText(message.text);
  const { text, attachments } = inlineMessage(message);
  let copied = false;
  const copy = (event: ClipboardEvent) => {
    if (!event.clipboardData) return;
    copied = fileClipboard("", sessionId, () => attachments).copy(event.clipboardData, text);
    if (copied) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  };
  document.addEventListener("copy", copy, true);
  try {
    document.execCommand("copy");
  } finally {
    document.removeEventListener("copy", copy, true);
  }
  if (!copied) throw new Error("clipboard unavailable");
}

function inlinePart(sessionId: string, marker: string, part: FilePart, key = ++count): Pending {
  const { attachment, file, loading, missingName } = part;
  const url = file?.type.startsWith("image/") ? URL.createObjectURL(file) : null;
  return { key, marker, sessionId, file, url, attachment: attachment && { ...attachment, marker }, loading, missingName,
    problem: file || attachment || loading ? "" : t.attach.reselect };
}

export function fileClipboard(scope: string, sessionId: string, saved: () => Attachment[]) {
  const owner = () => draftMachine(sessionId) ?? targetOf(sessionId)?.machineId;
  const sources = () => {
    const parts = new Map<string, FilePart>();
    for (const attachment of saved()) {
      if (attachment.marker) parts.set(attachment.marker, { file: null, attachment });
    }
    for (const { marker, attachment, file, missingName, loading, stored } of pendingOf(scope)) {
      parts.set(marker, { file, attachment, missingName, loading, stored });
    }
    return parts;
  };
  // Begin the read before a cut can remove the encrypted upload from its
  // draft. Undo and paste can outlive both the marker and the original slot.
  const capture = (part: FilePart) => {
    if (part.stored && !part.loading) part.loading = loadUpload(scope, part.stored).catch(() => undefined);
    return part;
  };
  return {
    // Keep only deleted files in the editor's undo stack. The normal upload
    // is cancelled immediately. Undo starts a fresh one if necessary.
    removed(before: string, after: string) {
      const lost = untrack(() => [...sources()].filter(([marker]) => before.includes(marker) && !after.includes(marker)));
      if (!lost.length) return;
      for (const [, part] of lost) capture(part);
      const machine = untrack(owner);
      return (text: string) => {
        const same = !!machine && owner() === machine;
        const active = new Set(pendingOf(scope).map((part) => part.marker));
        const added: Pending[] = [];
        for (const [marker, part] of lost) {
          if (active.has(marker) || !text.includes(marker)) continue;
          if (same) added.push(inlinePart(sessionId, marker, part));
          else added.push({ key: ++count, marker, sessionId, file: null, attachment: null, url: null,
            missingName: part.attachment?.name ?? part.file?.name ?? part.missingName, problem: t.attach.reselect });
        }
        if (added.length) enqueue(scope, added);
      };
    },
    copy(data: DataTransfer, text: string, linewise = false): boolean {
      const machine = owner();
      if (!machine) return false;
      const parts: CopyPart[] = [];
      let start = 0;
      // Match the actual markers, including attachments from older queued messages.
      const spans = [];
      for (const [marker, source] of sources()) {
        if (!marker) continue;
        for (let at = text.indexOf(marker); at >= 0; at = text.indexOf(marker, at + marker.length)) {
          spans.push({ at, end: at + marker.length, source });
        }
      }
      if (!spans.length) return false;
      spans.sort((left, right) => left.at - right.at || right.end - left.end);
      for (const { at, end, source } of spans) {
        if (at < start) continue;
        parts.push(text.slice(start, at), capture(source));
        start = end;
      }
      parts.push(text.slice(start));
      const id = crypto.randomUUID();
      const plain = parts.map((part) => typeof part === "string" ? part :
        `【${part.attachment?.name ?? part.file?.name ?? part.missingName ?? "file"}】`).join("");
      data.setData("text/plain", plain);
      data.setData(CLIP_TYPE, id);
      // Async clipboard reads can omit non-standard MIME types.
      data.setData("text/html", `<span title="weft-${id}">${escapeHtml(plain)}</span>`);
      clip = { id, machine, parts, linewise };
      return true;
    },
    paste(data: DataTransfer) {
      if (!clip || owner() !== clip.machine) return;
      if (data.getData(CLIP_TYPE) !== clip.id && !data.getData("text/html").includes(`title="weft-${clip.id}"`)) return;
      const added: Pending[] = [];
      const text = clip.parts.map((part) => {
        if (typeof part === "string") return part;
        const { file, attachment } = part;
        const key = ++count;
        const marker = markerFor(attachment?.name ?? file?.name ?? part.missingName ?? "file", key);
        added.push(inlinePart(sessionId, marker, part, key));
        return marker;
      }).join("");
      enqueue(scope, added);
      return { text, linewise: clip.linewise };
    },
  };
}

/** The files chosen for the next message of a session, in the order chosen. */
export const pendingOf = (sessionId: string): Pending[] => pending[sessionId] ?? NONE;

const inserters = new Map<string, { insert: Editor["insert"]; ready: (prose: boolean) => boolean }>();

export function insertText(id: string, text: string, at?: "end"): boolean {
  const editor = inserters.get(id);
  if (!editor?.ready(true)) return false;
  editor.insert(text, at);
  return true;
}

export function bindFiles(id: string, insert: Editor["insert"], ready: (prose: boolean) => boolean): () => void {
  inserters.set(id, { insert, ready });
  return () => inserters.delete(id);
}

export function filesIn(id: string, text: string): Pending[] {
  return pendingOf(id).filter((held) => text.includes(held.marker))
    .sort((left, right) => text.indexOf(left.marker) - text.indexOf(right.marker));
}

// Hold the same lease as the preview until the attachment is available.
// This also reads the encrypted cache when the machine is offline.
function draftFile(id: string, owner: string, attachment: Attachment, signal: AbortSignal): Promise<File> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => createRoot((dispose) => {
    const cancel = () => {
      dispose();
      reject(new Error(t.attach.unresolved));
    };
    signal.addEventListener("abort", cancel, { once: true });
    createEffect(() => {
      const session = sessionOf(id);
      if (!session || session.archived || session.needs_access ||
          byId(hub.presets, session.preset_id)?.machine_id !== owner) return;
      return fileOf(id, attachment.path);
    }, (state) => {
      if (state?.status === "loading") return;
      signal.removeEventListener("abort", cancel);
      const blob = state?.status === "ready" && state.file.blob;
      if (!blob || blob.size !== attachment.size) return cancel();
      dispose();
      resolve(new File([blob], attachment.name, { type: attachment.mime }));
    });
  }));
}

// Capture all sources before the first await. A receipt can retire a local
// preview while the next file is still being read.
export async function stashFiles(
  id: string, owner: string, text: string, saved: Attachment[], signal: AbortSignal,
) {
  const sources = new Map<string, () => Promise<File | undefined>>();
  for (const file of saved) {
    if (file.marker && text.includes(file.marker)) sources.set(file.marker, () => draftFile(id, owner, file, signal));
  }
  for (const { marker, file, loading, stored, attachment } of filesIn(id, text)) {
    sources.set(marker, async () => file ?? loading ?? (stored ? loadUpload(id, stored) :
      attachment ? draftFile(id, owner, attachment, signal) : undefined));
  }
  for (const [marker] of text.matchAll(/【[^【】\r\n]+ · \d{13}】/g)) {
    if (!sources.has(marker)) throw new Error(t.attach.unresolved);
  }
  const files = new Map<string, File>();
  for (const [marker, read] of [...sources].sort(([a], [b]) => text.indexOf(a) - text.indexOf(b))) {
    signal.throwIfAborted();
    const file = await read();
    if (!file) throw new Error(t.attach.unresolved);
    files.set(marker, file);
  }
  return files;
}

export function restoreStashFiles(id: string, files: Map<string, File>) {
  enqueue(id, [...files].map(([marker, file]) => inlinePart(id, marker, { file, attachment: null })));
}

export function orderedFiles(id: string, text: string, saved: Attachment[]): Attachment[] | null {
  const local = filesIn(id, text);
  if (local.some((entry) => !entry.attachment)) return null;
  const files = new Map(saved.map((file) => [file.marker, file]));
  for (const entry of local) files.set(entry.marker, entry.attachment!);
  for (const [marker] of text.matchAll(/【[^【】\r\n]+ · \d{13}】/g)) if (!files.has(marker)) return null;
  return [...files.values()].filter((file) => file.marker && text.includes(file.marker))
    .sort((left, right) => text.indexOf(left.marker!) - text.indexOf(right.marker!));
}

// Old upload paths belong to the original machine. Keep local bytes for
// unsent edits, invalidate in-flight replies, and reconcile with the new
// machine's draft before trying to upload anything again.
export function moveDraft(id: string, text: string | null, saved: Attachment[]): void {
  if (!text) return dropPending(id);
  const kept = filesIn(id, text);
  drop(id, (held) => !text.includes(held.marker));
  const moving = kept.map((held) => ({
    ...held, key: ++count, source: held.attachment ?? held.source, attachment: null, problem: "", missingName: held.file?.name ?? held.attachment?.name ?? held.missingName,
  }));
  for (const file of saved) {
    const marker = file.marker;
    if (marker && text.includes(marker) && !kept.some((held) => held.marker === marker)) {
      moving.push({ marker, sessionId: id, key: ++count, file: null, url: null, attachment: null,
        problem: "", source: file, missingName: file.name });
    }
  }
  setPending((draft) => { draft[id] = moving; });
}

// A failed outbox reservation returns uncommitted bytes to the composer.
// Its preview URL was retired when the original edit left the box.
export function restoreLocal(id: string, files: Attachment[], local: Map<string, File>) {
  if (!local.size) return;
  const parts: Pending[] = [];
  for (const attachment of files) {
    const marker = attachment.marker;
    const file = marker && local.get(marker);
    if (marker && file) parts.push(inlinePart(id, marker, { file, attachment }));
  }
  enqueue(id, parts);
}

export function restoreWaiting(id: string, waiting: UploadRef[]) {
  if (!waiting.length) return;
  setPending((draft) => {
    draft[id] = waiting.map((stored) => ({
      key: ++count, marker: stored.marker, sessionId: id, file: null, url: null, attachment: null,
      stored, missingName: stored.name, problem: "",
    }));
  });
}

// Limit decrypted files in memory per machine. A slow upload must not
// block draft restoration on an unrelated machine.
async function resumeUpload(id: string, key: number, ref: UploadRef) {
  if (!pendingOf(id).some((item) => item.key === key && item.stored)) return;
  const file = await loadUpload(id, ref).catch(() => undefined);
  await restoreFile(id, key, file);
}

async function restoreFile(id: string, key: number, file?: File) {
  const part = pendingOf(id).find((item) => item.key === key);
  if (!part) return;
  if (!file) return change(id, key, (item) => { delete item.loading; item.problem = t.attach.reselect; });
  const url = file.type.startsWith("image/") ? URL.createObjectURL(file) : null;
  change(id, key, (item) => {
    item.file = file;
    item.url = url;
    delete item.missingName;
    delete item.stored;
    delete item.loading;
  });
  if (id === part.sessionId) window.setTimeout(() => resumeDraft(id), 0);
  await hand(id, part.sessionId, key, file);
}

const resuming = new Map<string, Promise<void>>();
export function reconcileDraftFiles(id: string, remote: Attachment[]): void {
  const files = new Map(remote.map((file) => [file.marker, file]));
  const matches = (held: Pending) => {
    const file = files.get(held.marker);
    const saved = held.stored ?? held.source;
    const id = held.stored?.upload ?? uploadId(held.source?.path);
    return !!file && !held.file && !!held.missingName && !!id && id === uploadId(file.path) &&
      saved?.size === file.size && saved.name === file.name;
  };
  drop(id, matches);
  for (const held of pendingOf(id)) {
    if (!held.missingName || matches(held)) continue;
    if (held.stored) {
      const { stored, key } = held;
      const machine = targetOf(id)?.machineId ?? id;
      const previous = resuming.get(machine) ?? Promise.resolve();
      const next = previous.then(() => resumeUpload(id, key, stored))
        .catch(() => change(id, key, (file) => { file.problem = t.attach.reselect; }))
        .finally(() => { if (resuming.get(machine) === next) resuming.delete(machine); });
      resuming.set(machine, next);
    } else if (held.file) {
      change(id, held.key, (file) => { delete file.missingName; });
      void hand(id, id, held.key, held.file);
    } else {
      change(id, held.key, (file) => { file.problem = t.attach.reselect; });
    }
  }
}

/** Adds files to the next message of a session and hands them to its machine. */
export function attach(id: string, files: Iterable<File> | null | undefined, sessionId = id): boolean {
  const editor = inserters.get(id);
  if (!editor?.ready(false)) return false;
  const added = Array.from(files ?? [], (file) => {
    const url = file.type.startsWith("image/") ? URL.createObjectURL(file) : null;
    const key = ++count;
    return { key, sessionId, marker: markerFor(file.name, key), file, url, attachment: null, problem: "" };
  });
  if (!added.length) return false;
  enqueue(id, added);
  editor.insert(added.map((item) => item.marker).join(""));
  return true;
}

function enqueue(id: string, added: Pending[]): void {
  setPending((draft) => { (draft[id] ??= []).push(...added); });
  for (const { key, sessionId, file, attachment, loading } of added) {
    if (loading) void loading.then((data) => restoreFile(id, key, data));
    else if (file && !attachment) void hand(id, sessionId, key, file);
  }
}

/** Tries again to hand over a file the machine did not get. */
export function retry(sessionId: string, key: number): void {
  const held = pendingOf(sessionId).find((one) => one.key === key);
  if (!held?.problem || !held.file) return;
  change(sessionId, key, (one) => { one.problem = ""; delete one.progress; });
  void hand(sessionId, held.sessionId, key, held.file);
}

/** A file lives only as long as its marker. The upload checks its key
 * between blocks, so removing the marker also cancels the transfer. */
export function keepReferenced(id: string, text: string, accepted?: Set<string | null>): void {
  drop(id, (item) => accepted ? accepted.has(item.marker) : !text.includes(item.marker));
}

export function clearAttachments(): void {
  clip = undefined;
  for (const id of Object.keys(pending)) dropPending(id);
}

/** Forgets the files chosen for a session that no longer exists. */
export function dropPending(sessionId: string): void {
  drop(sessionId, () => true);
}

function drop(sessionId: string, gone: (held: Pending) => boolean): void {
  const leaving = pendingOf(sessionId).filter(gone);
  if (leaving.length === 0) return;
  const keys = new Set(leaving.map((one) => one.key));
  for (const one of leaving) if (one.url) URL.revokeObjectURL(one.url);
  setPending((draft) => {
    const held = draft[sessionId];
    if (!held) return;
    for (let at = held.length - 1; at >= 0; at--) if (keys.has(held[at].key)) held.splice(at, 1);
    if (held.length === 0) delete draft[sessionId];
  });
}

function change(sessionId: string, key: number, apply: (held: Pending) => void): void {
  setPending((draft) => {
    const held = draft[sessionId]?.find((one) => one.key === key);
    if (held) apply(held);
  });
}

async function hand(id: string, sessionId: string, key: number, file: File): Promise<void> {
  try {
    if (file.size > UPLOAD_LIMIT) throw new Error(t.attach.tooLarge(UPLOAD_LIMIT >> 20));
    const active = () => pendingOf(id).some((item) => item.key === key);
    let last = 0;
    const attachment = await upload(sessionId, file, active, (bytes) => {
      const progress = Math.floor(bytes * 100 / file.size);
      if (progress > last && progress < 100) change(id, key, (held) => { held.progress = last = progress; });
    });
    if (!active()) return;
    // The message that shows it need not fetch back what this device sent.
    keepFile(sessionId, attachment.path, attachment.mime, file);
    change(id, key, (held) => {
      held.attachment = { ...attachment, marker: held.marker };
      held.uploaded = Date.now();
    });
    if (id === sessionId) window.setTimeout(() => resumeDraft(id), 0);
  } catch (error) {
    const reason = reasonOf(error);
    change(id, key, (held) => (held.problem = reason === "offline" ? t.attach.offline : reason));
  }
}
