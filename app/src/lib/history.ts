// A connection multiplexes large replies and subscriptions. Only complete
// JSON frames enter session state. The same lane is never used concurrently.

import { inflateSync } from "fflate";
import { fromBase64 } from "./bytes";
import type { Attachment, DaemonToClient, Item, Lane, Queued, Reply } from "../proto";

const LIMIT = 384 << 10;
const FRAME_MAX = 64 << 20;

export function streamOf(lane: Exclude<Lane, string>): number {
  if (typeof lane === "number") return lane;
  if ("draft" in lane) return lane.draft;
  if ("side" in lane) return lane.side;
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
  worker?: Worker;
}

export class Frames {
  private partial = new Map<number | string, Frame>();
  private files = new Map<string, (reply?: Reply) => void>();

  file(id: string, done: (reply?: Reply) => void) {
    this.files.set(id, done);
  }

  private buffer?: Uint8Array;
  private bytes = 0;

  drop(lane: number | string): void {
    this.clear(lane);
    if (typeof lane === "number") {
      this.clear(laneKey({ draft: lane }));
      this.clear(laneKey({ side: lane }));
      this.clear(laneKey({ queue: lane }));
      this.clear(laneKey({ controls: lane }));
      this.clear(laneKey({ status: lane }));
    }
  }

  private clear(key: number | string): void {
    const frame = this.partial.get(key);
    frame?.worker?.terminate();
    if (typeof key === "string") this.files.delete(key);
    this.bytes -= frame?.size ?? 0;
    this.partial.delete(key);
  }

  read({ lane, data, last }: Extract<DaemonToClient, { type: "chunk" }>): DaemonToClient | undefined {
    if (data.length > 80 << 10) throw new Error("oversized block");
    const bytes = inflateSync(fromBase64(data), { out: this.buffer ??= new Uint8Array(LIMIT + 1) });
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
      const done = this.files.get(key);
      if (done) {
        if (!frame.worker) {
          const worker = frame.worker = new Worker(new URL("./fileWorker.ts", import.meta.url), { type: "module" });
          worker.onmessage = (event) => done(event.data);
          worker.onerror = () => done();
          for (const part of frame.parts) worker.postMessage({ id: key, text: part, last: false });
          frame.parts.length = 0;
        }
        // Completing, cancelling or expiring the request drops this lane.
        frame.worker.postMessage({ id: key, text, last });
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

// A tool near the start can have the most recent edit, so a partial snapshot
// is a version prefix. It may be resumed but never shown as a transcript.
export class History {
  private items = new Map<number, Item>();
  through = 0;
  bytes = 0;

  // Match the daemon's copy. Never share mutable rows between live
  // stores or copy the parent's read grants. Large text stays immutable.
  inherit(rows: readonly Item[], len: number): void {
    for (let i = 0; i < len; i++) {
      const { id, ord, seq, at, parent, body } = rows[i];
      const item: Item = { id, ord, seq, at, parent, body };
      if (body.kind === "user") {
        const { text, references: _, ...fields } = body;
        item.body = { ...structuredClone(fields), text };
      } else item.body = "text" in body ? { ...body } : structuredClone(body);
      this.bytes += itemSize(item);
      this.items.set(ord, item);
      this.through = Math.max(this.through, seq);
    }
  }

  stage(items: Item[]): void {
    for (const item of items) {
      const previous = this.items.get(item.ord);
      this.bytes += itemSize(item) - (previous ? itemSize(previous) : 0);
      this.items.set(item.ord, item);
      this.through = Math.max(this.through, item.seq);
    }
  }

  since(seq: number): Item[] {
    return Array.from(this.items.values()).filter((item) => item.seq > seq).sort((a, b) => a.seq - b.seq);
  }

  finish(tail: Item[], len: number): Item[] {
    this.stage(tail);
    return Array.from(this.items.values()).filter((item) => item.ord < len).sort((a, b) => a.ord - b.ord);
  }
}
