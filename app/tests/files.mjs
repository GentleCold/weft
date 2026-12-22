import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";
import { after, test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { deflateRawSync } from "node:zlib";
import { Frames } from "../src/lib/history.ts";
import { createRequests } from "../src/lib/requests.ts";

globalThis.window = { setTimeout, clearTimeout };

const imports = registerHooks({
  resolve(name, context, next) {
    if (name === "../proto") return next("../proto/constants.ts", context);
    const modules = ["../lib/bytes", "../lib/fileBlocks", "../lib/filetypes", "../lib/paths", "../strings",
      "./icons", "./paths", "./bytes"];
    return next(modules.includes(name) ? name + ".ts" : name, context);
  },
});
after(() => imports.deregister());
const { FileBlocks } = await import("../src/lib/fileBlocks.ts");

test("raw files require an active read, a single exact length and a matching digest", async () => {
  const data = Buffer.alloc(14 << 20, 0xa5);
  const reply = { kind: "file", data: null, size: data.length, digest: createHash("sha256").update(data).digest("hex") };
  const frames = new Frames();
  let received = 0;
  const blocks = new FileBlocks((n, total) => {
    assert(n > received && total === data.length);
    received = n;
  });
  const header = { type: "chunk", lane: "file", file_size: data.length, last: false };
  const part = data.subarray(0, 60 << 10);
  assert.throws(() => frames.read(header, part), /unexpected/);
  frames.file(header.lane, assert.fail, blocks);
  frames.read(header, part);
  await assert.rejects(blocks.finish(reply));
  while (received < data.length) {
    const end = Math.min(received + part.length, data.length);
    frames.read({ ...header, last: end === data.length }, data.subarray(received, end));
  }
  assert.deepEqual(Buffer.from(await blocks.finish(reply)), data);
  await assert.rejects(blocks.finish({ ...reply, digest: "stale" }));
  await assert.rejects(blocks.finish({ ...reply, data: "mixed" }));
  const bytes = new ArrayBuffer(data.length);
  await assert.rejects(blocks.finish({ ...reply, decoded: { bytes, blob: new Blob([bytes]) } }));
  frames.drop(header.lane);
  assert.throws(() => frames.read(header, part), /unexpected/);
  const other = new FileBlocks(() => {});
  assert(!other.append(part, (20 << 20) + 1, false));
  assert(!other.append(part, part.length, false));
  assert(!other.append(part, data.length, true));
  assert(other.append(part, data.length, false));
  assert(!other.append(part, data.length - 1, false));
  assert(!other.append(part, part.length, true));
});

test("completed file workers release assembly bytes and keep their download slots", async (t) => {
  const workers = new Map();
  globalThis.Worker = class {
    postMessage({ id, last }) {
      this.id = id;
      this.last = last;
      workers.set(id, this);
    }
    terminate() { workers.delete(this.id); }
  };
  t.after(() => { delete globalThis.Worker; });
  const frames = new Frames();
  const requests = createRequests((id) => frames.drop(id));
  t.after(() => requests.abandon());
  const sent = [];
  const download = (name, signal) => frames.download(signal, () => requests.ask((id) => {
    sent.push(name);
    frames.file(id, (file) => file ? requests.settle(id, file) : requests.reject(id, "decode failed"));
    return true;
  }, undefined, signal));
  const read = (lane, block, last = false) => frames.read({ type: "chunk", lane, last }, block);
  const blockSize = 384 << 10;
  const raw = Buffer.alloc(blockSize * 3 / 4);
  const block = deflateRawSync(raw.toString("base64"));
  const file = (id) => {
    const size = 20 << 20;
    const [head, tail] = JSON.stringify({ type: "response", request_id: id,
      reply: { kind: "file", path: "example", mime: "text/plain", size, data: "payload" } }).split("payload");
    read(id, deflateRawSync(head));
    for (let i = 0; i < Math.floor(size / raw.length); i++) read(id, block);
    read(id, deflateRawSync(raw.subarray(0, size % raw.length).toString("base64") + tail), true);
    assert.equal(workers.get(id).last, true);
  };

  const active = new AbortController();
  const waiting = new AbortController();
  const first = download("first", active.signal);
  const second = download("second");
  const cancelled = download("cancelled", waiting.signal);
  const third = download("third");
  file("r1");
  file("r2");
  // Two files still decoding plus this unrelated frame exceed 64 MiB.
  read(1, deflateRawSync('{"type":"rejected","reason":"'));
  for (let i = 0; i < 32; i++) read(1, block);
  assert.equal(read(1, deflateRawSync('"}'), true).reason.length, 12 << 20);
  waiting.abort();
  await assert.rejects(cancelled, { name: "AbortError" });
  assert.deepEqual(sent, ["first", "second"]);
  active.abort();
  const fourth = download("fourth");
  await assert.rejects(first, /cancelled/);
  assert.deepEqual(sent, ["first", "second", "third"]);
  assert.deepEqual([...workers.keys()], ["r2"]);
  workers.get("r2").onmessage({ data: { kind: "file" } });
  assert.equal((await second).kind, "file");
  assert.deepEqual(sent, ["first", "second", "third", "fourth"]);
  assert.equal(workers.size, 0);
  read("r3", block);
  read("r3", block);
  workers.get("r3").onerror();
  await assert.rejects(third, /decode failed/);
  requests.abandon();
  await assert.rejects(fourth, /offline/);
  assert.equal(workers.size, 0);
});

test("aborting during slot handoff skips the send and admits the next file", async () => {
  const frames = new Frames();
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const active = [first, second].map((job) => frames.download(undefined, () => job.promise));
  const cancel = new AbortController();
  const waiting = frames.download(cancel.signal, assert.fail);
  first.resolve();
  // The first request has transferred its slot, but the waiter has not resumed.
  await Promise.resolve();
  cancel.abort();
  const next = frames.download(undefined, async () => "next");
  await assert.rejects(waiting, { name: "AbortError" });
  assert.equal(await next, "next");
  second.resolve();
  await Promise.all(active);
});

// Exercise Solid's browser lifecycle with an in-memory cache and a pending query.
test("only visible readers keep a cached file transfer alive", async (t) => {
  const fixture = "data:text/javascript," + encodeURIComponent(`
    export const fileKey = (_, path) => path;
    export const sessionAsset = () => ({
      retain: async () => {},
      read: async () => ({ bytes: new ArrayBuffer(1), meta: { path: "example", mime: "text/plain", digest: "old" } }),
    });
    export class DaemonError extends Error {}
    let online = true;
    export const reachable = () => online;
    export const connect = value => { online = value; };
    export const calls = [];
    export const query = (_, request, kind, signal, options) => new Promise((resolve, reject) => {
      calls.push({ request, signal, resolve, reject, ...options });
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  `);
  const hooks = registerHooks({
    resolve(name, context, next) {
      if (name === "solid-js") return next(name, { ...context, conditions: ["browser", ...context.conditions] });
      if (context.parentURL.endsWith("/state/files.ts")) {
        if (name === "./hub" || name === "./sessions") return next(fixture, context);
      }
      return next(name, context);
    },
  });
  t.after(() => hooks.deregister());
  const { createRoot, createEffect, createSignal } = await import("solid-js");
  const { calls, connect } = await import(fixture);
  const { fileOf, clearFiles } = await import("../src/state/files.ts");
  const [first, showFirst] = createSignal(true);
  const [second, showSecond] = createSignal(true);
  const dispose = createRoot((dispose) => {
    for (const visible of [first, second]) createEffect(() => fileOf("s", "example", visible()), () => {});
    return dispose;
  });
  t.after(() => { dispose(); clearFiles(); });
  await tick();
  const cached = fileOf("s", "example", false).file;
  assert.ok(cached.url);
  assert.equal(fileOf("s", "example", false).validation, "pending");
  assert.equal(calls.length, 1);
  showFirst(false);
  await tick();
  assert.equal(calls[0].signal.aborted, false);
  showSecond(false);
  await tick();
  assert.equal(calls[0].signal.aborted, true);
  assert.equal(fileOf("s", "example", false).file, cached);
  showFirst(true);
  await tick();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].request.known, "old");
  calls[1].resolve({ kind: "file", digest: "old", data: null });
  await tick();
  assert.equal(fileOf("s", "example", false).file, cached);
  assert.equal(fileOf("s", "example", false).validation, undefined);

  const [visible, show] = createSignal(true);
  const stop = createRoot(dispose => {
    createEffect(() => fileOf("s", "clip.mp4", visible()), () => {});
    return dispose;
  });
  t.after(stop);
  await tick();
  const video = () => fileOf("s", "clip.mp4", false);
  const copy = video().file;
  assert.equal(video().validation, "pending");
  assert.equal(calls[2].request.known, "old");
  assert(calls[2].separate);
  calls[2].blocks.append(new Uint8Array(1024), 4096, false);
  await tick();
  assert.equal(video().file, copy);
  assert.deepEqual(video().progress, { received: 1024, size: 4096 });
  calls[2].reject(Error("offline"));
  await tick();
  assert(!calls[3].separate);
  assert.equal(video().progress, undefined);
  assert.equal(video().file, copy);
  assert.equal(video().validation, "pending");
  calls[3].reject(Error("request timed out"));
  await tick();
  assert.equal(video().validation, "offline");
  assert.equal(video().file, copy);
  assert.equal(calls.length, 4);
  show(false);
  await tick();
  show(true);
  await tick();
  assert.equal(calls.length, 5);
  assert(calls[4].separate);
  assert.equal(calls[4].request.known, "old");
  assert.equal(video().validation, "pending");
  calls[4].blocks.append(new Uint8Array(512), 1024, false);
  await tick();
  show(false);
  await tick();
  assert(calls[4].signal.aborted);
  connect(false);
  show(true);
  await tick();
  assert.equal(calls.length, 5);
  assert.equal(video().file, copy);
  assert.equal(video().progress, undefined);
  assert.equal(video().validation, "offline");
  show(false);
  await tick();
  connect(true);
  show(true);
  await tick();
  assert.equal(calls[5].request.known, "old");
  // A second thread sharing the URL must not observe cancellation as
  // a successful validation, even for one render before its own read.
  const shared = () => fileOf("other", "clip.mp4", false);
  assert.equal(shared().validation, "pending");
  show(false);
  clearFiles("s");
  assert.equal(shared().file, copy);
  assert.equal(shared().validation, "offline");
  assert(calls[5].signal.aborted);
  await tick();
  const leave = createRoot(dispose => {
    createEffect(() => fileOf("other", "clip.mp4"), () => {});
    return dispose;
  });
  t.after(leave);
  await tick();
  assert.equal(shared().validation, "pending");
  calls[6].resolve({ kind: "file", digest: "old", data: null });
  await tick();
  assert.equal(shared().validation, undefined);

  // A thumbnail may outlive the viewer. The timeout itself must not
  // cause a loop, but mounting a second reader must try again.
  const thumbnail = createRoot(dispose => {
    createEffect(() => fileOf("other", "photo.jpg"), () => {});
    return dispose;
  });
  t.after(thumbnail);
  await tick();
  assert.equal(calls[7].request.binary, true);
  assert.equal(calls[7].separate, false);
  assert.ok(calls[7].blocks);
  calls[7].reject(Error("request timed out"));
  await tick();
  assert.equal(calls.length, 8);
  const viewer = createRoot(dispose => {
    createEffect(() => fileOf("other", "photo.jpg"), () => {});
    return dispose;
  });
  t.after(viewer);
  await tick();
  assert.equal(calls.length, 9);
  assert.equal(calls[8].request.known, "old");
  calls[8].reject(Error("request timed out"));
  await tick();
  assert.equal(calls.length, 9);

  // A PDF can use raw blocks without opening another connection. An older
  // daemon can still answer with the existing inline metadata.
  const pdf = createRoot(dispose => {
    createEffect(() => fileOf("other", "pages.PDF"), () => {});
    return dispose;
  });
  t.after(pdf);
  await tick();
  const request = calls[9];
  assert.equal(request.request.binary, true);
  assert.equal(request.separate, false);
  assert.ok(request.blocks);
  request.resolve({ kind: "file", digest: "old", data: null });
  await tick();
  assert.equal(fileOf("other", "pages.PDF", false).validation, undefined);
});
