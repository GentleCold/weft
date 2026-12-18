// Use the real Tauri Channel to exercise IPC ordering without opening sockets.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { deflateRawSync } from "node:zlib";
import { mockIPC } from "@tauri-apps/api/mocks";
import { createServer } from "vite";

const vite = await createServer({
  configFile: false,
  envDir: false,
  server: { middlewareMode: true, watch: null, hmr: false, ws: false },
  optimizeDeps: { noDiscovery: true },
});
after(() => vite.close());
globalThis.window = Object.assign(new EventTarget(), {
  crypto, setTimeout, clearTimeout, setInterval, clearInterval, matchMedia: () => ({ matches: false }),
});
globalThis.document = Object.assign(new EventTarget(), { visibilityState: "visible" });
mockIPC(() => assert.fail("unexpected IPC"));
const { createLink } = await vite.ssrLoadModule("/src/lib/link.ts");
const { openSocket } = await vite.ssrLoadModule("/src/lib/socket.ts");
const { Frames } = await vite.ssrLoadModule("/src/lib/history.ts");

const meeting = {
  url: "wss://example.org", room: "1".repeat(32), node: "2".repeat(32),
  secret: "3".repeat(64), relayKey: "4".repeat(64),
};

function native() {
  const dials = [];
  const writes = [];
  const closed = [];
  const first = Promise.withResolvers();
  const stalled = Promise.withResolvers();
  mockIPC((cmd, args) => {
    switch (cmd) {
      case "socket_run":
        dials.push((index, message) => window.__TAURI_INTERNALS__.runCallback(args.events.id, { index, message }));
        first.resolve();
        return dials.length;
      case "socket_close":
        closed.push(args.id);
        break;
      case "socket_write":
        writes.push(args);
        return stalled.promise;
      default:
        assert.fail(cmd);
    }
  });
  return { dials, writes, closed, started: first.promise, release: stalled.resolve };
}

test("a greeting delivered in the same task as open starts Noise once", async (t) => {
  const { dials, writes, closed, started, release } = native();
  const link = createLink({ meeting, onStatus() {}, onMessage: assert.fail });
  t.after(() => { link.close(); release(); });
  await started;
  // Tauri buffers index 1 and drains it synchronously when index 0 arrives.
  dials[0](1, "ready");
  dials[0](0, 1);
  await tick();
  assert.deepEqual(writes.map((packet) => packet.length), [48]);
  assert.deepEqual(closed, []);
  dials[0](2, "ready");
  await tick();
  assert.deepEqual(closed, [1]);
  assert.equal(writes.length, 1);
});

test("wake events share a pending dial and closing cancels it", async (t) => {
  const { dials, closed, started, writes } = native();
  const link = createLink({ meeting, onStatus() {}, onMessage: assert.fail });
  t.after(link.close);
  await started;
  document.dispatchEvent(new Event("visibilitychange"));
  window.dispatchEvent(new Event("online"));
  await tick();
  assert.equal(dials.length, 1);
  link.close();
  await tick();
  assert.deepEqual(closed, [1]);
  dials[0](0, 1);
  dials[0](1, "ready");
  await tick();
  assert.equal(writes.length, 0);
});

test("a stalled writer closes at the byte budget without dropping packets on a live socket", async () => {
  const { dials, closed, started, writes, release } = native();
  let ended = 0;
  const opening = openSocket(meeting.url, { onText: assert.fail, onClose: () => ended++ }, meeting.relayKey);
  await started;
  dials[0](0, 1);
  const socket = await opening;
  socket.send(Uint8Array.of(7));
  await tick();
  for (let n = 0; n < 128; n++) socket.send(new Uint8Array(60_017));
  release();
  await tick();
  assert.equal(ended, 1);
  assert.deepEqual(closed, [1]);
  assert.deepEqual(writes, [Uint8Array.of(7)]);
});

test("interleaved chunks keep UTF-8 boundaries and a cancelled lane cannot leak into the next one", () => {
  const frames = new Frames();
  const read = (lane, bytes, last = true) => frames.read({ type: "chunk", lane, last }, deflateRawSync(bytes));
  const body = Buffer.from(JSON.stringify({ type: "rejected", reason: "纬" }));
  const split = body.length - 4;
  assert.equal(read(1, body.subarray(0, split), false), undefined);
  assert.equal(read({ queue: 2 }, body.subarray(0, 5), false), undefined);
  assert.deepEqual(read("file", '{"type":"pong"}'), { type: "pong" });
  frames.drop(2);
  assert.deepEqual(read(1, body.subarray(split)), { type: "rejected", reason: "纬" });
  assert.deepEqual(read({ queue: 2 }, '{"type":"pong"}'), { type: "pong" });
  assert.throws(() => read(3, Buffer.alloc((384 << 10) + 1)), /invalid frame size/);
});

test("remote commands stay out of chat without hiding project or thread receipts", async () => {
  const { needsReply, visibleStep, StepIndex } = await vite.ssrLoadModule("/src/lib/steps.ts");
  const request = { kind: "exec" };
  const record = { state: "pending", ticket: { request } };
  const item = { body: { kind: "permission", proposal: { action: "remote", record }, chosen: null } };
  const index = new StepIndex();
  for (let ord = 0; ord < 100; ord++) {
    index.put({ ...item, id: String(ord), ord }, undefined, new Map());
  }
  assert.equal(index.boundary(0, 99), 0);
  assert(!needsReply(item));
  assert(!visibleStep(item));
  for (const state of ["connecting", "running", "declined", "cancelled", "unconfirmed", "completed", "failed"]) {
    record.state = state;
    assert(!needsReply(item));
    assert(!visibleStep(item));
  }
  for (const kind of ["projects", "create"]) {
    request.kind = kind;
    assert(!needsReply(item));
    assert(visibleStep(item));
  }
});

test("a malformed client route is rejected before opening a socket", async () => {
  const { openTunnel } = await vite.ssrLoadModule("/src/lib/tunnel.ts");
  await assert.rejects(openTunnel({ ...meeting, node: "../agent/" + meeting.node }, {}), /route/);
  await assert.rejects(openTunnel({ ...meeting, secret: "" }, {}), /secret/);
});
