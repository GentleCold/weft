// A connection multiplexes large replies and subscriptions. Only complete
// JSON frames enter session state. The same lane is never used concurrently.

import type { FileBlocks } from "./fileBlocks";
import { inflateSync } from "fflate";
import type { Attachment, DaemonToClient, Item, Lane, Queued, Reply } from "../proto";

const LIMIT = 384 << 10;
const FRAME_MAX = 64 << 20;

export function streamOf(lane: Exclude<Lane, string>): number {
  if (typeof lane === "number") return lane;
  if ("draft" in lane) return lane.draft;
  if ("queue" in lane) return lane.queue;
  return "controls" in lane ? lane.controls : lane.status;
}

// Positive numbers identify transcripts. Give each auxiliary producer its
// own negative key so partial frames cannot overlap a query or a transcript.
function laneKey(lane: Lane): number | string {
  if (typeof lane !== "object") return lane;
  const index = "draft" in lane ? 1 : "queue" in lane ? 2 : "controls" in lane ? 3 : "status" in lane ? 4 : 5;
  return -5 * streamOf(lane) - index;
}

interface Frame {
  parts: string[];
  decoder: TextDecoder;
  size: number;
}

interface FileJob {
  blocks?: FileBlocks;
  done: (reply?: Reply) => void;
  worker?: Worker;
}

export class Frames {
  private partial = new Map<number | string, Frame>();
  private files = new Map<string, FileJob>();
  private waiting = new Set<() => void>();
  private patches = new Set<() => void>();
  private downloads = 0;

  // Match the daemon's two bulk slots, but hold each through worker decoding.
  // Wait before registering a request so queued files have no data or timeout.
  async download<T>(signal: AbortSignal | undefined, send: () => Promise<T>, patch = false): Promise<T> {
    signal?.throwIfAborted();
    if (this.downloads < 2) this.downloads++;
    else await new Promise<void>((resolve, reject) => {
      const queue = patch ? this.patches : this.waiting;
      const cancel = () => {
        queue.delete(start);
        reject(signal?.reason);
      };
      const start = () => {
        queue.delete(start);
        signal?.removeEventListener("abort", cancel);
        resolve();
      };
      queue.add(start);
      signal?.addEventListener("abort", cancel, { once: true });
    });
    try {
      signal?.throwIfAborted();
      return await send();
    } finally {
      // Opening a file takes priority over the rest of a long patch list.
      const next = this.waiting.values().next().value ?? this.patches.values().next().value;
      if (next) next();
      else this.downloads--;
    }
  }

  file(id: string, done: (reply?: Reply) => void, blocks?: FileBlocks) {
    this.files.set(id, { done, blocks });
  }

  private buffer?: Uint8Array;
  private bytes = 0;

  drop(lane: number | string): void {
    this.clear(lane);
    if (typeof lane === "number") {
      this.clear(laneKey({ draft: lane }));
      this.clear(laneKey({ queue: lane }));
      this.clear(laneKey({ controls: lane }));
      this.clear(laneKey({ status: lane }));
    }
  }

  private clear(key: number | string): void {
    if (typeof key === "string") {
      this.files.get(key)?.worker?.terminate();
      this.files.delete(key);
    }
    this.releaseAssembly(key);
  }

  private releaseAssembly(key: number | string): void {
    this.bytes -= this.partial.get(key)?.size ?? 0;
    this.partial.delete(key);
  }

  read({ lane, last, file_size }: Extract<DaemonToClient, { type: "chunk" }>, data: Uint8Array): DaemonToClient | undefined {
    if (data.length > 60 << 10) throw new Error("oversized block");
    if (file_size !== undefined) {
      if (typeof lane !== "string" || this.partial.has(lane)) throw new Error("unexpected file block");
      const job = this.files.get(lane);
      if (!job?.blocks) throw new Error("unexpected file block");
      if (!job.blocks.append(data, file_size, last)) job.done();
      return;
    }
    const bytes = inflateSync(data, { out: this.buffer ??= new Uint8Array(LIMIT + 1) });
    const key = laneKey(lane);
    const frame: Frame = this.partial.get(key) ?? {
      decoder: new TextDecoder("utf-8", { fatal: true }), parts: [], size: 0,
    };
    if (!bytes.length || bytes.length > LIMIT || this.bytes + bytes.length > FRAME_MAX) {
      throw new Error("invalid frame size");
    }
    this.bytes += bytes.length;
    frame.size += bytes.length;
    this.partial.set(key, frame);
    const text = frame.decoder.decode(bytes, { stream: !last });
    if (typeof key === "string" && frame.size > 512 << 10) {
      const job = this.files.get(key);
      if (job) {
        if (!job.worker) {
          const worker = job.worker = new Worker(new URL("./fileWorker.ts", import.meta.url), { type: "module" });
          worker.onmessage = (event) => job.done(event.data);
          worker.onerror = () => job.done();
          for (const part of frame.parts) worker.postMessage({ id: key, text: part, last: false });
          frame.parts.length = 0;
        }
        job.worker.postMessage({ id: key, text, last });
        // The sender can reuse the assembly budget immediately. The request
        // still owns the worker until it completes, expires or is cancelled.
        if (last) this.releaseAssembly(key);
        return;
      }
    }
    frame.parts.push(text);
    if (last) {
      this.clear(key);
      return JSON.parse(frame.parts.join(""));
    }
  }
}

export function ownPrompt(item?: Item) {
  return !!item && !item.parent && item.body.kind === "user" &&
    item.body.route?.source == null && item.body.route?.wake_at == null;
}

/** Newest first. Repeated text at different positions is intentional. */
export function pastPrompts(items: readonly Item[], before = Infinity, limit = 10) {
  const rows: { ord: number; body: Extract<Item["body"], { kind: "user" }> }[] = [];
  for (let i = items.length - 1; i >= 0 && rows.length < limit; i--) {
    const { body, ord } = items[i];
    if (ord < before && body.kind === "user" && ownPrompt(items[i])) {
      rows.push({ ord, body });
    }
  }
  return rows;
}

/** Approximate retained size without serializing a whole session per edit. */
export function messageSize(text: string, files: Attachment[]) {
  return 2 * (text.length + files.reduce((n, file) =>
    n + 96 + file.name.length + file.path.length + file.mime.length + (file.marker?.length ?? 0), 0));
}

export function queueSize(entries: Queued[]) {
  return entries.reduce((n, entry) => n + 448 + messageSize(entry.text, entry.attachments)
    + (entry.reply?.answers.reduce((bytes, s) => bytes + 32 + 2 * s.length, 0) ?? 0)
    + (entry.notify ? 224 * Object.keys(entry.notify).length : 0), 0);
}

export function itemSize({ body }: Item): number {
  const chars = body.kind === "tool"
    ? body.label.length + (body.agent ? JSON.stringify(body.agent).length : 0)
      + body.diffs.reduce((n, diff) => n + diff.path.length + diff.patch.length + 96, 0)
    : body.kind === "user" ? messageSize(body.text, body.attachments) / 2
      + (body.references?.reduce((n, ref) => n + 16 + ref.length, 0) ?? 0)
    : "text" in body ? body.text.length : JSON.stringify(body).length;
  return 384 + 2 * chars;
}

// Copy only rows confirmed by the daemon. A fork never shares a mutable
// body or the parent's grants. Detached questions and other edits win.
export function forkItems(rows: readonly Item[], count: number, changes: Item[]): Item[] {
  const replaced = new Set(changes.map((item) => item.ord));
  const items = changes.slice();
  for (let i = 0; i < count; i++) {
    const { id, ord, seq, at, parent, body, source_bytes } = rows[i];
    if (replaced.has(ord)) continue;
    const item: Item = { id, ord, seq, at, parent, body, source_bytes };
    if (body.kind === "user") {
      const { text, references: _, ...fields } = body;
      item.body = { ...structuredClone(fields), text };
    } else item.body = "text" in body ? { ...body } : structuredClone(body);
    items.push(item);
  }
  return items;
}
