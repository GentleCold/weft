import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";
import { createServer } from "vite";

// Exercise both real link state machines with in-memory sockets and no device stores.
const solid = new URL("solid.js", import.meta.resolve("solid-js"));
const { flush } = await import(solid);
const vite = await createServer({
  configFile: false, envDir: false,
  server: { middlewareMode: true, watch: null, hmr: false, ws: false },
  optimizeDeps: { noDiscovery: true },
  resolve: { alias: { "solid-js": fileURLToPath(solid) } },
  plugins: [{
    name: "transfer-fixture",
    load(id) {
      if (id.endsWith("/lib/tunnel.ts")) return "export const openTunnel = (meeting, events) => meeting.open(events)";
      if (id.endsWith("/lib/cloud.ts")) return "export const openControl = undefined";
      if (id.endsWith("/lib/credentials.ts")) return "export const seal = async (_, value) => value, open = seal";
      if (id.endsWith("/lib/archives.ts")) return `
        export class NeedKey extends Error {}
        export async function reader(index) {
          if (index instanceof Error) throw index;
          return { index };
        }
      `;
      if (id.endsWith("/state/hub.ts")) return `
        export const targets = new Map(), targetOfMachine = id => targets.get(id);
        export const hub = { projects: [], presets: [] }, projectAt = () => {};
        export const importProject = async space => { hub.imported = space; };
        export const transferPresets = () => [], targetOf = projectAt, sessionOf = projectAt, executing = projectAt;
      `;
      if (id.endsWith("/state/pairing.ts")) return "export const profileKey = key => key, receiptStore = 'journal'";
      if (id.endsWith("/state/edits.ts")) return "export const saveEdit = async () => {}, removeEdit = saveEdit";
      if (id.endsWith("/lib/cache.ts")) return `
        export const onClearDownloads = () => {}, readSession = async () => {}, writeSession = async () => "saved";
        export const acceptHistory = readSession, rejectHistory = readSession, recentSessions = async () => [];
      `;
    },
  }],
});
after(() => vite.close());
globalThis.BroadcastChannel = undefined;
globalThis.document = new EventTarget();
globalThis.window = Object.assign(new EventTarget(), { matchMedia: () => ({}), setInterval: () => {} });
const storage = new Map();
Object.defineProperty(globalThis, "localStorage", { value: {
  getItem: key => storage.get(key),
  setItem: (key, value) => storage.set(key, value),
  removeItem: key => storage.delete(key),
} });
const { ask, closeAll, preloadRecent, upload, writeBlock } = await vite.ssrLoadModule("/src/state/sessions.ts");
const { projectTransfer, pendingTransfers } = await vite.ssrLoadModule("/src/state/projectTransfer.ts");
const { targets } = await vite.ssrLoadModule("/src/state/hub.ts");
beforeEach(t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  Object.assign(window, { setTimeout, clearTimeout, setInterval, clearInterval });
  t.after(() => { closeAll(); flush(); targets.clear(); storage.clear(); });
});

test("backup inspection preserves current harness IDs and refuses settings bound to a preset", async () => {
  const { inspect } = await vite.ssrLoadModule("/src/state/backup.ts");
  const { t } = await vite.ssrLoadModule("/src/strings.ts");
  const { NeedKey } = await vite.ssrLoadModule("/src/lib/archives.ts");
  await assert.rejects(inspect(new NeedKey()), NeedKey);
  await assert.rejects(inspect(new Error("invalid archive")), { message: t.backup.damaged });
  const space = {
    machine_id: "m", projects: [], presets: [{ id: "a", cli: "codex" }, { id: "b", cli: "codex" }],
    sessions: [{ preset_id: "b", provider_id: "p" }],
  };
  const entry = { space, name: "Example", proof: "fixture", omitted: 0, start: 0, bytes: 8 };
  const { entries } = await inspect([entry]);
  assert.deepEqual(entries[0].space.presets.map(p => p.id), ["a", "b"]);
  for (const binding of [{ native_auth: true }, { provider_id: "p" }]) {
    const old = structuredClone(entry);
    Object.assign(old.space.presets[0], binding);
    await assert.rejects(inspect([old]), { message: t.backup.unsupportedPreset });
  }
});

function machine(machineId) {
  const sockets = [];
  const target = { machineId, online: true, valid: () => targets.get(machineId) === target, sockets, meeting: {
    open(events) {
      const sent = [];
      const socket = {
        sent, closed: false,
        send(text) { sent.push(JSON.parse(text)); },
        close() { this.closed = true; },
        drop: events.onClose,
        welcome: () => events.onText('{"type":"welcome"}'),
        ask: step => sent.find(m => m.query?.action?.step === step),
        reply: ({ request_id }, reply = { kind: "transferred" }) =>
          events.onText(JSON.stringify({ type: "response", request_id, reply })),
        chunk: (lane, last, body) => events.onText(JSON.stringify({ type: "chunk", lane, last }), body),
      };
      sockets.push(socket);
      return socket;
    },
  } };
  targets.set(machineId, target);
  return target;
}

async function welcome(target, index = 0) {
  await tick();
  const socket = target.sockets[index];
  socket.welcome();
  await tick();
  return socket;
}

const archive = action => ({ kind: "archive", index: "index", action });
const finish = target => ask(target, archive({ step: "finish", id: "job" }), "transferred");
const write = (target, offset) => writeBlock(target, Uint8Array.of(1), offset, "job", archive);

test("a primary welcome immediately followed by close cannot admit a secondary", async () => {
  const target = machine("client");
  preloadRecent(() => target);
  const file = new File([new Uint8Array(512 << 10)], "fixture");
  const results = Promise.allSettled([
    finish(target), upload("thread", file, () => true, assert.fail), write(target, 0),
  ]);
  await tick();
  target.sockets[0].welcome();
  target.sockets[0].drop();
  await tick();
  assert.equal(target.sockets.length, 1);
  for (const result of await results) assert.match(result.reason.message, /offline/);
});

test("an unsent block waits for reconnect and allows slow replies, a sent write never replays", async t => {
  const target = machine("destination");
  const first = write(target, 0);
  const primary = await welcome(target);
  const secondary = await welcome(target, 1);
  secondary.reply(secondary.ask("write"));
  await first;
  primary.drop();
  assert.ok(secondary.closed);
  const next = write(target, 1);
  t.mock.timers.tick(500);
  const reconnected = await welcome(target, 2);
  const channel = await welcome(target, 3);
  const part = channel.ask("write");
  assert.equal(part.query.action.offset, 1);
  t.mock.timers.tick(899_999);
  channel.reply(part);
  await next;
  const interrupted = write(target, 2);
  await tick();
  reconnected.drop();
  await assert.rejects(interrupted, /offline/);
  t.mock.timers.tick(500);
  await welcome(target, 4);
  assert.equal(target.sockets.length, 5);
  assert.equal(channel.sent.filter(m => m.query?.action.step === "write").length, 2);
});

test("archive admission expires after eight seconds and rechecks the grant on welcome", async t => {
  const target = machine("destination");
  const pending = write(target, 0);
  t.mock.timers.tick(8_000);
  await assert.rejects(pending, /offline/);
  const revoked = write(target, 1);
  targets.delete(target.machineId);
  await tick();
  target.sockets[0].welcome();
  await assert.rejects(revoked, /offline/);
  assert.equal(target.sockets.length, 1);
});

function project(path = "/source") {
  const from = machine("from"), to = machine("to");
  const job = projectTransfer(from, to, { machine_id: "to", name: "fixture", cwd: "/copy" }, [], new Map());
  return { from, to, job, preparing: job.prepare(path) };
}

test("closing before the primary welcome withdraws the waiting project", async () => {
  const { from, job, preparing } = project();
  await tick();
  job.close();
  await assert.rejects(preparing, /offline/);
  await welcome(from);
  assert.equal(from.sockets.length, 1);
});

test("a transferred thread leaves provider-specific Antigravity levels and reminders behind", async t => {
  const { hub } = await vite.ssrLoadModule("/src/state/hub.ts");
  hub.presets = ["from", "to"].map(id => ({ id, machine_id: id, cli: "agy" }));
  t.after(() => { hub.presets = []; delete hub.imported; });
  const source = { preset_id: "from", model: "sample", effort: "high", unread_mark: "local" };
  const job = projectTransfer(machine("from"), machine("to"), { machine_id: "to", name: "fixture", cwd: "/copy" },
    [{ ...source, id: "one", provider_id: "provider" }, { ...source, id: "two" }, { ...source, id: "three", model: null }],
    new Map([["from", "to"]]));
  const preparing = job.prepare("/source");
  job.close();
  await preparing;
  assert.deepEqual(hub.imported.sessions.map(s => [s.model, s.effort, s.unread_mark]), [
    [null, null, undefined], ["sample", "high", undefined], [null, null, undefined],
  ]);
});

test("closing during a secondary dial releases the sole waiter", async () => {
  const { from, job, preparing } = project();
  await welcome(from);
  const dial = from.sockets[1];
  job.close();
  await assert.rejects(preparing, { name: "AbortError" });
  assert.ok(dial.closed);
  dial.welcome();
  await tick();
  assert.equal(dial.ask("prepare"), undefined);
});

test("closing a project leaves another waiter on the same dial intact", async () => {
  const { from, job, preparing } = project();
  const other = finish(from);
  await welcome(from);
  job.close();
  await assert.rejects(preparing, { name: "AbortError" });
  const channel = await welcome(from, 1);
  assert.equal(channel.ask("prepare"), undefined);
  channel.reply(channel.ask("finish"));
  await other;
  assert.equal(from.sockets.length, 2);
});

const snapshot = { kind: "project_snapshot", id: "source", bytes: 1, digest: "digest" };

test("a closed multipart prepare drains outstanding parts without dispatching the final part", async t => {
  const compression = globalThis.CompressionStream;
  globalThis.CompressionStream = undefined;
  t.after(() => { globalThis.CompressionStream = compression; });
  const { from, job, preparing } = project("/" + "x".repeat(64 << 10));
  await welcome(from);
  const source = await welcome(from, 1);
  const parts = source.sent.filter(m => m.type === "command_part");
  assert.ok(parts.length && parts.every(m => !m.last));
  job.close();
  for (const part of parts) source.reply(part);
  await assert.rejects(preparing);
  assert.deepEqual(source.sent.filter(m => m.type === "command_part"), parts);
});

test("a staging ID returned after close is released", async () => {
  const { from, job, preparing } = project();
  await welcome(from);
  const source = await welcome(from, 1);
  job.close();
  source.reply(source.ask("prepare"), snapshot);
  assert.equal(await preparing, undefined);
  await tick();
  assert.equal(source.ask("cancel").query.action.id, "source");
});

async function copying(bytes = 1) {
  const { from, to, job, preparing } = project();
  await welcome(from);
  const source = await welcome(from, 1);
  source.reply(source.ask("prepare"), { ...snapshot, bytes });
  await preparing;
  const copy = job.copy(() => {}, () => {});
  await welcome(to);
  const destination = await welcome(to, 1);
  destination.reply(destination.ask("receive"), { kind: "receiving", id: "receiver" });
  await tick();
  return { source, destination, job, copy };
}

test("close drops the partial read, acknowledges late chunks and releases both jobs", async () => {
  const { source, destination, job, copy } = await copying();
  const { request_id } = source.ask("read");
  source.chunk(request_id, false, deflateRawSync('{"type":"response",'));
  job.close();
  await assert.rejects(copy, /cancelled/);
  await tick();
  assert.deepEqual(source.sent.find(m => m.type === "cancel_request"), { type: "cancel_request", request_id });
  source.chunk(request_id, true, Uint8Array.of(255));
  assert.equal(source.sent.filter(m => m.type === "chunk_ack").length, 2);
  assert.equal(source.ask("cancel").query.action.id, "source");
  assert.equal(destination.ask("cancel").query.action.id, "receiver");
  assert.equal(destination.ask("write"), undefined);
});

test("close cancels read ahead and drains the outstanding write without starting finish", async () => {
  const { source, destination, job, copy } = await copying(2);
  source.reply(source.ask("read"), { kind: "project_chunk", data: "AQ==" });
  await tick();
  const next = source.sent.find(m => m.query?.action.step === "read" && m.query.action.offset === 1);
  const write = destination.ask("write");
  job.close();
  await assert.rejects(copy, { name: "AbortError" });
  await tick();
  assert.equal(source.sent.find(m => m.type === "cancel_request").request_id, next.request_id);
  assert.ok(source.ask("cancel"));
  assert.ok(destination.ask("cancel"));
  assert.equal(destination.sent.some(m => m.type === "cancel_request"), false);
  destination.reply(write);
  await tick();
  assert.equal(destination.ask("finish"), undefined);
  assert.equal(storage.size, 0);
});

test("aborting a full write window leaves credits charged until the last receipt", async () => {
  const target = machine("destination");
  const controller = new AbortController();
  const first = writeBlock(target, new Uint8Array(128 << 10), 0, "old", archive, controller.signal);
  await welcome(target);
  const socket = await welcome(target, 1);
  const writes = () => socket.sent.filter(m => m.query?.action.step === "write");
  const pending = writes();
  assert.equal(pending.length, 8);
  const queued = new AbortController();
  const skipped = writeBlock(target, Uint8Array.of(1), 0, "skipped", archive, queued.signal);
  const next = write(target, 0);
  await tick();
  controller.abort();
  queued.abort();
  await assert.rejects(first, { name: "AbortError" });
  await assert.rejects(skipped, { name: "AbortError" });
  for (const request of pending.slice(1)) socket.reply(request);
  await tick();
  assert.deepEqual(writes(), pending);
  socket.reply(pending[0], { kind: "failed", text: "job cancelled" });
  await tick();
  assert.equal(writes().length, 9);
  assert.equal(writes().at(-1).query.action.id, "job");
  socket.reply(writes().at(-1));
  await next;
});

test("a missing write receipt retires the transfer socket before reusing its credits", async t => {
  const target = machine("destination");
  const controller = new AbortController();
  const first = writeBlock(target, Uint8Array.of(1), 0, "old", archive, controller.signal);
  const primary = await welcome(target);
  const socket = await welcome(target, 1);
  controller.abort();
  await assert.rejects(first, { name: "AbortError" });
  const queued = write(target, 0);
  await tick();
  t.mock.timers.tick(900_000);
  await assert.rejects(queued, /offline/);
  assert.ok(socket.closed);
  assert.equal(primary.closed, false);
  assert.equal(socket.sent.filter(m => m.query?.action.step === "write").length, 1);
  const fresh = write(target, 0);
  const replacement = await welcome(target, 2);
  replacement.reply(replacement.ask("write"));
  await fresh;
});

test("close during finish preserves the receipt after a lost reply", async () => {
  const { source, destination, job, copy } = await copying();
  source.reply(source.ask("read"), { kind: "project_chunk", data: "AQ==" });
  await tick();
  destination.reply(destination.ask("write"));
  await tick();
  assert.ok(destination.ask("finish"));
  job.close();
  assert.equal(destination.ask("cancel"), undefined);
  destination.drop();
  await assert.rejects(copy, /offline/);
  assert.equal((await pendingTransfers())[0].receiver, "receiver");
});
