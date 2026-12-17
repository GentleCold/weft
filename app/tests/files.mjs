import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { deflateRawSync } from "node:zlib";
import { Frames } from "../src/lib/history.ts";
import { createRequests } from "../src/lib/requests.ts";

globalThis.window = { setTimeout, clearTimeout };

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
      read: async () => ({ bytes: new ArrayBuffer(1), meta: { path: "example", mime: "text/plain", digest: "old" } }),
    });
    export class DaemonError extends Error {}
    export const reachable = () => true;
    export const calls = [];
    export const query = (_, request, kind, signal) => new Promise((resolve, reject) => {
      calls.push({ request, signal, resolve });
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  `);
  const hooks = registerHooks({
    resolve(name, context, next) {
      if (name === "solid-js") return next(name, { ...context, conditions: ["browser", ...context.conditions] });
      if (context.parentURL.endsWith("/state/files.ts")) {
        if (name === "./hub" || name === "./sessions") return next(fixture, context);
        if (name === "../lib/bytes") return next(name + ".ts", context);
      }
      return next(name, context);
    },
  });
  t.after(() => hooks.deregister());
  const { createRoot, createEffect, createSignal } = await import("solid-js");
  const { calls } = await import(fixture);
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
});
