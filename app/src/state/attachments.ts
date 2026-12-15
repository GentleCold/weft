import { createStore } from "solid-js";

import { toBase64 } from "../lib/bytes";
import { reasonOf } from "../lib/format";
import { UPLOAD_LIMIT, type Attachment } from "../proto";
import { t } from "../strings";
import { keepFile } from "./files";
import { targetOf } from "./hub";
import { query, resumeDraft } from "./sessions";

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
  missingName?: string;
}

const [pending, setPending] = createStore<Record<string, Pending[]>>({});
const NONE: Pending[] = [];
let count = Date.now();

const CLIP_TYPE = "application/x-weft-attachments";
type CopyPart = string | { file: File | null; attachment: Attachment | null };
let clip: { id: string; machine: string; parts: CopyPart[] } | undefined;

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
  if (!message.attachments.length) return navigator.clipboard.writeText(message.text);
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

export function fileClipboard(scope: string, sessionId: string, saved: () => Attachment[]) {
  return {
    copy(data: DataTransfer, text: string): boolean {
      const machine = targetOf(sessionId)?.machineId;
      if (!machine) return false;
      const sources = new Map<string, Exclude<CopyPart, string>>();
      for (const attachment of saved()) {
        if (attachment.marker) sources.set(attachment.marker, { file: null, attachment });
      }
      for (const { marker, attachment, file } of pendingOf(scope)) {
        if (file || attachment) sources.set(marker, { file, attachment });
      }
      const parts: CopyPart[] = [];
      let start = 0;
      // Match the actual markers, including attachments from older queued messages.
      const spans = [];
      for (const [marker, source] of sources) {
        if (!marker) continue;
        for (let at = text.indexOf(marker); at >= 0; at = text.indexOf(marker, at + marker.length)) {
          spans.push({ at, end: at + marker.length, source });
        }
      }
      if (!spans.length) return false;
      spans.sort((left, right) => left.at - right.at || right.end - left.end);
      for (const { at, end, source } of spans) {
        if (at < start) continue;
        parts.push(text.slice(start, at), source);
        start = end;
      }
      parts.push(text.slice(start));
      const id = crypto.randomUUID();
      data.setData("text/plain", parts.map((part) => typeof part === "string" ? part :
        `【${part.attachment?.name ?? part.file?.name ?? "file"}】`).join(""));
      data.setData(CLIP_TYPE, id);
      clip = { id, machine, parts };
      return true;
    },
    paste(data: DataTransfer): string | undefined {
      if (!clip || data.getData(CLIP_TYPE) !== clip.id || targetOf(sessionId)?.machineId !== clip.machine) return;
      const added: Pending[] = [];
      const text = clip.parts.map((part) => {
        if (typeof part === "string") return part;
        const { file, attachment } = part;
        const key = ++count;
        const marker = markerFor(attachment?.name ?? file!.name, key);
        const url = file?.type.startsWith("image/") ? URL.createObjectURL(file) : null;
        added.push({ key, marker, sessionId, file, url, attachment: attachment && { ...attachment, marker }, problem: "" });
        return marker;
      }).join("");
      enqueue(scope, added);
      return text;
    },
  };
}

/** The files chosen for the next message of a session, in the order chosen. */
export const pendingOf = (sessionId: string): Pending[] => pending[sessionId] ?? NONE;

const inserters = new Map<string, (text: string) => void>();

export function bindFiles(id: string, insert: (text: string) => void): () => void {
  inserters.set(id, insert);
  return () => inserters.delete(id);
}

export function filesIn(id: string, text: string): Pending[] {
  return pendingOf(id).filter((held) => text.includes(held.marker))
    .sort((left, right) => text.indexOf(left.marker) - text.indexOf(right.marker));
}

export function orderedFiles(id: string, text: string, saved: Attachment[]): Attachment[] | null {
  const local = filesIn(id, text);
  if (local.some((entry) => !entry.attachment)) return null;
  const files = new Map(saved.map((file) => [file.marker, file]));
  for (const entry of local) if (!files.has(entry.marker)) files.set(entry.marker, entry.attachment!);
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
    ...held, key: ++count, attachment: null, problem: "", missingName: held.file?.name ?? held.attachment?.name,
  }));
  for (const file of saved) {
    const marker = file.marker;
    if (marker && text.includes(marker) && !kept.some((held) => held.marker === marker)) {
      moving.push({ marker, sessionId: id, key: ++count, file: null, url: null, attachment: null,
        problem: "", missingName: file.name });
    }
  }
  setPending((draft) => { draft[id] = moving; });
}

export function reconcileDraftFiles(id: string, remote: Attachment[]): void {
  const markers = new Set(remote.map((entry) => entry.marker));
  drop(id, (held) => !!held.missingName && markers.has(held.marker));
  for (const held of pendingOf(id)) {
    if (!held.missingName || markers.has(held.marker)) continue;
    if (held.file) {
      change(id, held.key, (file) => { delete file.missingName; });
      void hand(id, id, held.key, held.file);
    } else {
      change(id, held.key, (file) => { file.problem = t.attach.reselect; });
    }
  }
}

/** Adds files to the next message of a session and hands them to its machine. */
export function attach(id: string, files: Iterable<File> | null | undefined, sessionId = id): void {
  const added = Array.from(files ?? [], (file) => {
    const url = file.type.startsWith("image/") ? URL.createObjectURL(file) : null;
    const key = ++count;
    return { key, sessionId, marker: markerFor(file.name, key), file, url, attachment: null, problem: "" };
  });
  if (!added.length) return;
  const insert = inserters.get(id);
  if (!insert) {
    for (const item of added) if (item.url) URL.revokeObjectURL(item.url);
    return;
  }
  enqueue(id, added);
  insert(added.map((item) => item.marker).join(""));
}

function enqueue(id: string, added: Pending[]): void {
  setPending((draft) => { (draft[id] ??= []).push(...added); });
  for (const { key, sessionId, file, attachment } of added) {
    if (file && !attachment) void hand(id, sessionId, key, file);
  }
}

/** Tries again to hand over a file the machine did not get. */
export function retry(sessionId: string, key: number): void {
  const held = pendingOf(sessionId).find((one) => one.key === key);
  if (!held?.problem || !held.file) return;
  change(sessionId, key, (one) => (one.problem = ""));
  void hand(sessionId, held.sessionId, key, held.file);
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
    const data = toBase64(new Uint8Array(await file.arrayBuffer()));
    const { attachment } = await query(sessionId, { kind: "put", name: file.name || "file", data }, "stored");
    if (!pendingOf(id).some((item) => item.key === key)) return;
    // The message that shows it need not fetch back what this device sent.
    keepFile(sessionId, attachment.path, attachment.mime, file);
    change(id, key, (held) => (held.attachment = { ...attachment, marker: held.marker }));
    if (id === sessionId) window.setTimeout(() => resumeDraft(id), 0);
  } catch (error) {
    const reason = reasonOf(error);
    change(id, key, (held) => (held.problem = reason === "offline" ? t.attach.offline : reason));
  }
}
