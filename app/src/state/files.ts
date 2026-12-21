import { createSignal, getObserver, onCleanup } from "solid-js";

import { fileKey, sessionAsset } from "./hub";
import { FileBlocks } from "../lib/fileBlocks";
import { videoPath } from "../lib/filetypes";
import { extension } from "../lib/paths";
import { t } from "../strings";
import type { FileReply } from "../lib/fileWorker";
import { fromBase64, hex } from "../lib/bytes";
import { DaemonError, query, reachable } from "./sessions";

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

interface Progress { received: number; size: number }

export type FileState =
  | { status: "loading"; progress?: Progress }
  | { status: "ready"; file: LoadedFile; validation?: "pending" | "offline"; progress?: Progress }
  | { status: "failed"; reason: string; offline?: boolean };

// Each mounted consumer holds a lease. Readers that share a URL also
// share the transfer, but unrelated file changes do not rerender them.
interface Entry {
  state: FileState;
  readers: number;
  visible: Map<object, symbol>;
  sessions: Map<string, string>;
  digest?: string;
  stale?: boolean;
  request?: { session: string; controller: AbortController };
  track: () => number;
  changed: () => void;
}
const files = new Map<string, Entry>();
const MAX_BYTES = 160 << 20;
type Header = { path: string; mime: string; digest: string };
let trimTimer: number | undefined;

function entry(key: string, id: string, path: string): Entry {
  let value = files.get(key);
  if (!value) {
    const [track, change] = createSignal(0);
    value = { state: { status: "loading" }, sessions: new Map([[id, path]]), readers: 0,
      visible: new Map(), track,
      changed: () => change((n) => n + 1) };
  } else {
    files.delete(key);
    if (!value.sessions.has(id)) {
      value.sessions.set(id, path);
      void sessionAsset(id, "file", path)?.retain();
      if (!value.request) value.stale = true;
    }
  }
  files.set(key, value);
  return value;
}

function release(file: Entry) {
  file.request?.controller.abort();
  file.request = undefined;
  if (file.state.status === "ready" && file.state.file.url) URL.revokeObjectURL(file.state.file.url);
}

// Partial transfer details belong to the request, never to the cached URL.
function cancelRead(file: Entry) {
  if (!file.request) return;
  file.request.controller.abort();
  file.request = undefined;
  file.stale = true;
  // Another thread may have queued a save against this shared entry.
  // A cancelled refresh leaves only an explicitly downloadable copy.
  file.state = file.state.status === "ready"
    ? { status: "ready", file: file.state.file, validation: "offline" }
    : { status: "loading" };
  file.changed();
}

function trim(): void {
  trimTimer = undefined;
  let bytes = 0;
  for (const { state } of files.values()) if (state.status === "ready") bytes += state.file.blob?.size ?? 0;
  for (const [key, file] of files) {
    if (bytes <= MAX_BYTES && files.size <= 512) break;
    if (file.readers) continue;
    if (file.state.status === "ready") bytes -= file.state.file.blob?.size ?? 0;
    release(file);
    files.delete(key);
  }
}

function put(file: Entry, state: FileState): void {
  release(file);
  file.state = state;
  trimTimer ??= window.setTimeout(trim, 1000);
  file.changed();
}

/** A hidden tab keeps its loaded file and scroll position. Only visible
 * readers start or continue a transfer. */
export function fileOf(sessionId: string, path: string, active = true): FileState {
  const key = fileKey(sessionId, path);
  const file = entry(key, sessionId, path);
  file.track();
  const state = file.state;
  // A cached URL survives a link loss. Keep a visibility dependency
  // after a placeholder becomes an image, and validate by digest on return.
  if (state.status === "ready" && !reachable(sessionId)) file.stale = true;
  const observer = getObserver();
  if (observer && (active || state.status === "ready")) {
    file.readers++;
    const lease = Symbol();
    if (active) {
      // A new viewer retries a timeout even with a thumbnail still open.
      // An existing observer rerendering the same failure must not retry.
      if (!file.visible.has(observer) && state.status === "ready" && state.validation === "offline") {
        file.stale = true;
      }
      file.visible.set(observer, lease);
    }
    onCleanup(() => {
      file.readers--;
      // Keep the lease through a synchronous rerender or thumbnail handoff.
      queueMicrotask(() => {
        if (file.visible.get(observer) === lease) file.visible.delete(observer);
        if (file.visible.size || files.get(key) !== file) return;
        cancelRead(file);
        if (!file.readers) trimTimer ??= window.setTimeout(trim, 1000);
      });
    });
  }
  if (active && !file.request && (state.status === "loading" ||
      (file.stale || (state.status === "failed" && state.offline)) && reachable(sessionId))) {
    queueMicrotask(() => {
      if (file.visible.size && !file.request && file.state === state && files.get(key) === file &&
          file.sessions.has(sessionId) && fileKey(sessionId, path) === key) void load(sessionId, path, file);
    });
  }
  return state;
}

export function reloadFile(sessionId: string, path: string): void {
  void load(sessionId, path, entry(fileKey(sessionId, path), sessionId, path));
}

/** Revalidate only the running prototype. Never cancel a shared transfer. */
export function watchPrototype(sessionId: string, path: string) {
  const timer = window.setInterval(() => {
    if (document.hidden || !reachable(sessionId)) return;
    const file = files.get(fileKey(sessionId, path));
    if (file?.visible.size && file.state.status === "ready" && !file.request && file.digest) {
      void load(sessionId, path, file);
    }
  }, 2500);
  return () => clearInterval(timer);
}

/** The sender already has this blob. */
export function keepFile(sessionId: string, path: string, mime: string, blob: Blob): void {
  const file = { path, mime, size: blob.size, blob, url: URL.createObjectURL(blob) };
  const held = entry(fileKey(sessionId, path), sessionId, path);
  put(held, { status: "ready", file });
  held.digest = undefined;
  held.stale = false;
  const cache = sessionAsset<Header>(sessionId, "file", path);
  if (cache) void blob.arrayBuffer().then(async (bytes) => {
    const digest = hex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
    if (held.state.status !== "ready" || held.state.file !== file) return;
    held.digest = digest;
    await cache.write({ path, mime, digest }, bytes);
    retainShared(held, sessionId);
  }).catch(() => {});
}

// A second view may have joined while the first was fetching or sealing
// the bytes. Record its interest without making another copy.
function retainShared(file: Entry, sessionId: string) {
  for (const [id, path] of file.sessions) {
    if (id !== sessionId && files.get(fileKey(id, path)) === file) void sessionAsset(id, "file", path)?.retain();
  }
}

export function clearFiles(sessionId?: string): void {
  for (const [key, file] of files) {
    if (sessionId && !file.sessions.delete(sessionId)) continue;
    if (sessionId && file.sessions.size) {
      if (file.request?.session === sessionId) cancelRead(file);
      continue;
    }
    release(file);
    files.delete(key);
  }
}

function loaded(path: string, mime: string, size: number, data?: ArrayBuffer, prepared?: Blob) {
  const blob = prepared ?? (data ? new Blob([data], { type: mime }) : null);
  return { status: "ready" as const, file: { path, mime, size, blob, url: blob && URL.createObjectURL(blob) } };
}

async function load(sessionId: string, path: string, file: Entry) {
  file.request?.controller.abort();
  file.stale = false;
  const controller = new AbortController();
  const { signal } = controller;
  file.request = { session: sessionId, controller };
  const cache = sessionAsset<Header>(sessionId, "file", path);
  if (file.state.status !== "ready") {
    file.state = { status: "loading" };
    file.changed();
  }
  try {
    if (file.state.status !== "ready") {
      const saved = await cache?.read();
      if (signal.aborted) return;
      if (saved?.bytes) {
        const { path, mime, digest } = saved.meta;
        file.digest = digest;
        file.state = loaded(path, mime, saved.bytes.byteLength, saved.bytes);
      }
    }
    const known = file.state.status === "ready" ? file.digest : undefined;
    // Cached bytes are immediately readable. A queued save must wait for
    // the matching digest or the replacement, even on a manual refresh.
    if (file.state.status === "ready" && known) {
      file.state = { status: "ready", file: file.state.file, validation: "pending" };
      file.changed();
    }
    const video = videoPath(path);
    // Keep PDF reads on the open tunnel. The file size is unknown until the reply.
    const binary = video || extension(path) === "pdf";
    const request = { kind: "read_file", path, known, binary: binary || undefined } as const;
    const read = async (separate: boolean) => {
      let percent = -1;
      const blocks = binary ? new FileBlocks((received, size) => {
        const next = Math.floor(100 * received / size);
        if (signal.aborted || file.state.status === "failed" || next === percent) return;
        percent = next;
        file.state = { ...file.state, progress: { received, size } };
        file.changed();
      }) : undefined;
      const options = blocks ? { blocks, separate } : undefined;
      const reply: FileReply = await query(sessionId, request, "file", signal, options);
      const raw = await blocks?.finish(reply).catch(() => { throw new Error(t.viewer.readFailed); });
      return { reply, raw };
    };
    // A failed secondary dial or interrupted video must not strand a live viewer.
    const { reply, raw } = await read(video).catch(error => {
      if (!video || signal.aborted || !(error instanceof Error) ||
          error.message !== "offline" || !reachable(sessionId)) throw error;
      if (file.state.status !== "failed" && file.state.progress) {
        file.state = { ...file.state, progress: undefined };
        file.changed();
      }
      return read(false);
    });
    if (signal.aborted) return;
    file.stale = false;
    if (known && reply.digest === known && file.state.status === "ready") {
      file.request = undefined;
      file.state = { status: "ready", file: file.state.file };
      file.changed();
      return;
    }
    const bytes = raw ?? reply.decoded?.bytes ?? (reply.data === null ? undefined : fromBase64(reply.data).buffer);
    if (bytes ? bytes.byteLength !== reply.size : reply.digest) throw new Error(t.viewer.readFailed);
    file.digest = reply.digest;
    put(file, loaded(reply.path, reply.mime, reply.size, bytes, reply.decoded?.blob));
    if (bytes && reply.digest) {
      void cache?.write({ path: reply.path, mime: reply.mime, digest: reply.digest }, bytes)
        .then(() => retainShared(file, sessionId));
    } else void cache?.drop();
  } catch (error) {
    if (signal.aborted) return;
    const reason = error instanceof Error ? error.message : String(error);
    const offline = reason === "offline";
    if (error instanceof DaemonError) void cache?.drop();
    if (file.state.status === "ready" && (offline || reason === "request timed out")) {
      file.request = undefined;
      // Leave explicit offline saves available. A reconnect revalidates
      // the copy, while an online timeout must not start a retry loop.
      file.stale = !reachable(sessionId);
      file.state = { status: "ready", file: file.state.file, validation: "offline" };
      file.changed();
    } else {
      const message = offline || reason === "request timed out" ? t.viewer.interrupted : reason;
      put(file, { status: "failed", reason: message, offline: offline && !reachable(sessionId) });
    }
  }
}
