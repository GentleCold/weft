// Files fetched from the machines sessions run on. A file is fetched once and
// kept while the app runs, so a message that shows it does not ask again.

import { createSignal } from "solid-js";

import { query } from "./sessions";

export interface LoadedFile {
  /** The absolute path on the machine. */
  path: string;
  mime: string;
  size: number;
  /** The content, or null when the daemon found the file too large to send. */
  blob: Blob | null;
  /** An address for `blob` that an `img` or a download link can use. */
  url: string | null;
}

export type FileState =
  | { status: "loading" }
  | { status: "ready"; file: LoadedFile }
  | { status: "failed"; reason: string };

// A plain map and one signal that counts its changes. Files are few, and a
// file's state is replaced whole, which is not what a store is for.
const files = new Map<string, FileState>();
const [changes, setChanges] = createSignal(0);
const LOADING: FileState = { status: "loading" };

/** The file at `path` on the machine of session `sessionId`. The first call
 *  starts the fetch; whatever reads this follows its progress. */
export function fileOf(sessionId: string, path: string): FileState {
  changes();
  const key = `${sessionId}\n${path}`;
  const known = files.get(key);
  if (known) return known;
  // Reading must not write: the fetch starts after the caller is done.
  queueMicrotask(() => {
    if (!files.has(key)) load(sessionId, path, key);
  });
  return LOADING;
}

/** Fetches the file again, for one that may have changed. */
export function reloadFile(sessionId: string, path: string): void {
  load(sessionId, path, `${sessionId}\n${path}`);
}

function load(sessionId: string, path: string, key: string): void {
  const put = (state: FileState) => {
    const old = files.get(key);
    if (old?.status === "ready" && old.file.url) URL.revokeObjectURL(old.file.url);
    files.set(key, state);
    setChanges((count) => count + 1);
  };
  put(LOADING);
  query(sessionId, { kind: "read_file", path }, "file")
    .then((reply) => {
      const blob = reply.data === null ? null : new Blob([decodeBase64(reply.data)], { type: reply.mime });
      const url = blob && URL.createObjectURL(blob);
      put({ status: "ready", file: { path: reply.path, mime: reply.mime, size: reply.size, blob, url } });
    })
    .catch((error: Error) => put({ status: "failed", reason: error.message }));
}

function decodeBase64(data: string): Uint8Array<ArrayBuffer> {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let at = 0; at < binary.length; at++) bytes[at] = binary.charCodeAt(at);
  return bytes;
}
