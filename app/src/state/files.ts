import { createSignal } from "solid-js";

import { fromBase64 } from "../lib/bytes";
import { query, reachable } from "./sessions";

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
  | { status: "failed"; reason: string; offline?: boolean };

// A plain map and one signal that counts its changes. Files are few, and a
// file's state is replaced whole, which is not what a store is for.
const files = new Map<string, FileState>();
const [changes, setChanges] = createSignal(0);
const LOADING: FileState = { status: "loading" };
const MAX_BYTES = 64 * 1024 * 1024;
const viewed = new Set<string>();
let trimTimer: number | undefined;

function trim(): void {
  trimTimer = undefined;
  let bytes = 0;
  for (const state of files.values()) if (state.status === "ready") bytes += state.file.blob?.size ?? 0;
  for (const [key, state] of files) {
    if (bytes <= MAX_BYTES && files.size <= 256) break;
    if (state.status === "loading" || viewed.has(key)) continue;
    if (state.status === "ready") {
      bytes -= state.file.blob?.size ?? 0;
      if (state.file.url) URL.revokeObjectURL(state.file.url);
    }
    files.delete(key);
  }
}

/** The file at `path` on the machine of session `sessionId`. The first call
 *  starts the fetch; whatever reads this follows its progress. */
export function fileOf(sessionId: string, path: string): FileState {
  changes();
  const key = `${sessionId}\n${path}`;
  const known = files.get(key);
  const again = known?.status === "failed" && known.offline && reachable(sessionId);
  if (known && !again) {
    viewed.add(key);
    files.delete(key);
    files.set(key, known);
    return known;
  }
  // Reading must not write: the fetch starts after the caller is done.
  queueMicrotask(() => {
    if (files.get(key) === known) load(sessionId, path, key);
  });
  return LOADING;
}

/** Fetches the file again, for one that may have changed. */
export function reloadFile(sessionId: string, path: string): void {
  load(sessionId, path, `${sessionId}\n${path}`);
}

/** Holds a file this device handed to the machine, as if it had been
 *  fetched from there. */
export function keepFile(sessionId: string, path: string, mime: string, blob: Blob): void {
  const file = { path, mime, size: blob.size, blob, url: URL.createObjectURL(blob) };
  put(`${sessionId}\n${path}`, { status: "ready", file });
}

export function clearFiles(sessionId?: string): void {
  for (const [key, state] of files) {
    if (sessionId && !key.startsWith(`${sessionId}\n`)) continue;
    if (state.status === "ready" && state.file.url) URL.revokeObjectURL(state.file.url);
    files.delete(key);
  }
}

function put(key: string, state: FileState): void {
  const old = files.get(key);
  if (old?.status === "ready" && old.file.url) URL.revokeObjectURL(old.file.url);
  files.set(key, state);
  viewed.clear();
  trimTimer ??= window.setTimeout(trim, 1000);
  setChanges((count) => count + 1);
}

function load(sessionId: string, path: string, key: string): void {
  const loading: FileState = { status: "loading" };
  put(key, loading);
  query(sessionId, { kind: "read_file", path }, "file")
    .then((reply) => {
      if (files.get(key) !== loading) return;
      const blob = reply.data === null ? null : new Blob([fromBase64(reply.data)], { type: reply.mime });
      const url = blob && URL.createObjectURL(blob);
      put(key, { status: "ready", file: { path: reply.path, mime: reply.mime, size: reply.size, blob, url } });
    })
    .catch((error: Error) => {
      if (files.get(key) === loading) put(key, { status: "failed", reason: error.message, offline: error.message === "offline" });
    });
}
