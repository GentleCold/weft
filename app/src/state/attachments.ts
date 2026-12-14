import { createStore } from "solid-js";

import { toBase64 } from "../lib/bytes";
import { reasonOf } from "../lib/format";
import { UPLOAD_LIMIT, type Attachment } from "../proto";
import { t } from "../strings";
import { keepFile } from "./files";
import { query, resumeDraft } from "./sessions";

export interface Pending {
  key: number;
  marker: string;
  sessionId: string;
  file: File;
  /** For a picture, an address an `img` can show. */
  url: string | null;
  /** Where the machine keeps the file, once it has it. */
  attachment: Attachment | null;
  /** Why the machine does not have it. Empty while the file is on its way or there. */
  problem: string;
}

const [pending, setPending] = createStore<Record<string, Pending[]>>({});
const NONE: Pending[] = [];
let count = Date.now();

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
  for (const entry of local) files.set(entry.marker, entry.attachment!);
  return [...files.values()].filter((file) => file.marker && text.includes(file.marker))
    .sort((left, right) => text.indexOf(left.marker!) - text.indexOf(right.marker!));
}

/** Adds files to the next message of a session and hands them to its machine. */
export function attach(id: string, files: Iterable<File> | null | undefined, sessionId = id): void {
  const added = Array.from(files ?? [], (file) => {
    const url = file.type.startsWith("image/") ? URL.createObjectURL(file) : null;
    const key = ++count;
    const name = (file.name || "file").replace(/[\r\n【】]/g, " ");
    return { key, sessionId, marker: `【${name} · ${key}】`, file, url, attachment: null, problem: "" };
  });
  if (!added.length) return;
  const insert = inserters.get(id);
  if (!insert) {
    for (const item of added) if (item.url) URL.revokeObjectURL(item.url);
    return;
  }
  setPending((draft) => {
    (draft[id] ??= []).push(...added);
  });
  insert(added.map((item) => item.marker).join(""));
  for (const { key, file } of added) void hand(id, sessionId, key, file);
}

/** Tries again to hand over a file the machine did not get. */
export function retry(sessionId: string, key: number): void {
  const held = pendingOf(sessionId).find((one) => one.key === key);
  if (!held?.problem) return;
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
