import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { inflateSync } from "node:zlib";
import { createServer } from "vite";

const vite = await createServer({
  configFile: false,
  envDir: false,
  server: { middlewareMode: true, watch: null, hmr: false, ws: false },
  optimizeDeps: { noDiscovery: true },
  plugins: [{
    name: "memory-tunnel",
    load(id) {
      if (id.endsWith("/lib/tunnel.ts")) return "export const openTunnel = (meeting, events) => meeting.open(events)";
      if (id.endsWith("/lib/cloud.ts")) return "export const openControl = undefined";
    },
  }],
});
after(() => vite.close());
beforeEach((t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  globalThis.window = Object.assign(new EventTarget(), { setTimeout, clearTimeout, setInterval, clearInterval });
  globalThis.document = new EventTarget();
});
const { Uplink } = await vite.ssrLoadModule("/src/lib/uplink.ts");
const { transmit } = await vite.ssrLoadModule("/src/lib/commands.ts");
const { MachineLink, Transfers, commandLanes } = await vite.ssrLoadModule("/src/lib/machineLink.ts");
const { createLink } = await vite.ssrLoadModule("/src/lib/link.ts");
const { PROMPT_LIMIT, INDEX_REQUEST_LIMIT } = await vite.ssrLoadModule("/src/proto/constants.ts");

test("an uplink serializes producers and admits at most eight unacknowledged parts", async () => {
  const uplink = new Uplink();
  const bytes = Buffer.alloc(512 << 10, "sample");
  const pending = [];
  let cursor = 0;
  const first = uplink.send(bytes, (offset, data, end) => {
    assert.equal(offset, cursor);
    assert.ok(end > offset && end - offset <= 52 << 10);
    assert.deepEqual(Buffer.from(data), bytes.subarray(offset, end));
    cursor = end;
    return new Promise((resolve) => pending.push(resolve));
  });
  const next = [];
  const second = uplink.send(new Blob(["next"]), async (offset, data, end) =>
    next.push([offset, new TextDecoder().decode(data), end]));
  await tick();
  assert.equal(pending.length, 8);
  pending.shift()();
  await tick();
  assert.equal(pending.length, 8);
  while (pending.length) {
    assert.ok(pending.length <= 8);
    assert.equal(next.length, 0);
    for (const ack of pending.splice(0)) ack();
    await tick();
  }
  await Promise.all([first, second]);
  assert.equal(cursor, bytes.length);
  assert.deepEqual(next, [[0, "next", 4]]);
});

test("a failed window drains before reuse and preserves even a falsy rejection", async () => {
  const uplink = new Uplink();
  for (const reason of [new Error("write failed"), undefined]) {
    const pending = [];
    const failed = uplink.send(new Uint8Array(512 << 10), () => {
      const part = Promise.withResolvers();
      pending.push(part);
      return part.promise;
    });
    let recovered = false;
    const retry = uplink.send(Uint8Array.of(1), async () => { recovered = true; });
    await tick();
    pending[0].reject(reason);
    await tick();
    assert.equal(pending.length, 8);
    assert.equal(recovered, false);
    for (const part of pending.slice(1)) part.resolve();
    await assert.rejects(failed, (error) => error === reason);
    await retry;
    assert.ok(recovered);
  }
});

for (const [mode, limit] of [["bulk", 256], ["command", 64], ["interactive", 32]]) {
  test(`a warm ${mode} lane limits outstanding bytes to ${limit} KiB when a link slows`, async () => {
    const uplink = new Uplink(undefined, mode);
    const bytes = new Uint8Array(1 << 20);
    await uplink.send(bytes, async () => {});
    const awaiting = [];
    let inFlight = 0, peak = 0, received = 0;
    const copy = uplink.send(bytes, (start, data, end) => {
      inFlight += data.length;
      peak = Math.max(peak, inFlight);
      return new Promise((resolve) => awaiting.push(() => {
        assert.equal(start, received);
        received = end;
        inFlight -= data.length;
        resolve();
      }));
    });
    await tick();
    while (awaiting.length) {
      awaiting.shift()();
      await tick();
    }
    await copy;
    assert.equal(received, bytes.length);
    // At 4 KiB/s the previous 427 KiB window exceeded the default 90s timeout.
    assert.ok(peak > 0 && peak <= limit << 10);
  });
}

test("local socket pressure pauses bulk writes while controls stay usable", async () => {
  const gate = Promise.withResolvers();
  const first = Promise.withResolvers();
  let sent = 0;
  let full = true;
  const uplink = new Uplink(() => full ? gate.promise : undefined);
  const bulk = uplink.send(new Uint8Array(128 << 10), async (at, _, end) => {
    sent = end;
    if (!at) await first.promise;
  });
  await tick();
  const blocked = sent;
  assert.ok(blocked > 0 && blocked <= 2048);
  await new Uplink().send(Uint8Array.of(1), async () => {});
  assert.equal(sent, blocked);
  full = false;
  gate.resolve();
  await tick();
  assert.ok(sent > blocked);
  first.resolve();
  await bulk;
  assert.equal(sent, 128 << 10);
});

function archive(space) {
  return { type: "ask", query: { kind: "archive", index: "index", action: { step: "prepare_archive", space } } };
}

function start(channel, command, signal) {
  let sent;
  const reply = channel.requests.ask((id) => {
    command.request_id = id;
    sent = transmit(channel, command, () => true);
    return true;
  }, "queued", signal);
  return { sent, reply };
}

function checkParts(parts, lane, command) {
  let offset = 0;
  const pieces = parts.map((part, i) => {
    assert.equal(part.type, "command_part");
    assert.equal(part.lane, lane);
    assert.equal(part.offset, offset);
    assert.equal(part.last, i === parts.length - 1);
    const bytes = Buffer.from(part.data);
    offset += bytes.length;
    return bytes;
  });
  assert.equal(parts.at(-1).compressed, true);
  assert.deepEqual(JSON.parse(inflateSync(Buffer.concat(pieces))), command);
}

test("a stalled escaped archive index leaves the interactive lane free", { timeout: 5000 }, async () => {
  const channel = new MachineLink();
  const parts = { archive: [], interactive: [] };
  const started = Promise.withResolvers();
  const ack = ({ request_id }) => channel.response({ type: "response", request_id, reply: { kind: "transferred" } });
  channel.link = { drain() {}, send(part, data) {
    assert.ok(!("data" in part) && data instanceof Uint8Array);
    parts[part.lane].push({ ...part, data });
    if (part.lane === "archive" && part.offset === 0) started.resolve();
    else ack(part);
    return true;
  } };
  const request = archive(JSON.stringify(Array(100_000).fill('a "quoted" title')));
  const answer = { type: "respond", session_id: "s", item_id: "q", response: { text: "纬".repeat(4096) } };
  assert.ok(Buffer.byteLength(JSON.stringify(request)) > PROMPT_LIMIT + 4096);
  const sending = start(channel, request);
  await started.promise;
  assert.equal(await start(channel, answer).sent, true);
  checkParts(parts.interactive, "interactive", answer);
  ack(parts.archive[0]);
  assert.equal(await sending.sent, true);
  assert.ok(parts.archive.length > 1);
  checkParts(parts.archive, "archive", request);
  ack(request);
  ack(answer);
});

test("the archive limit applies before compression and after JSON escaping", async () => {
  const request = archive('"'.repeat(INDEX_REQUEST_LIMIT / 2));
  await assert.rejects(transmit(new MachineLink(), request, () => true), RangeError);
});

function disableCompression(t) {
  const compression = globalThis.CompressionStream;
  globalThis.CompressionStream = undefined;
  t.after(() => { globalThis.CompressionStream = compression; });
}

test("a warm answer lane yields to Stop under pressure and pipelines parts at 500 ms RTT", async t => {
  disableCompression(t);
  let now = 100;
  t.mock.method(performance, "now", () => now);
  const channel = new MachineLink();
  const gate = Promise.withResolvers();
  const pending = [];
  const controls = [];
  let full = false;
  channel.link = {
    drain: () => full ? gate.promise : undefined,
    send(message, data) {
      if (data) pending.push({ ...message, size: data.length });
      else controls.push(message.type);
      return true;
    },
  };
  await channel.commands.interactive.send(new Uint8Array(1 << 20), async () => {});
  full = true;
  const answer = { type: "respond", session_id: "s", item_id: "q", response: Array(4).fill("x".repeat(65536)) };
  const { sent, reply } = start(channel, answer);
  await tick();
  assert.equal(pending.length, 1);
  assert.ok(pending[0].size <= 4096);
  assert.ok(channel.link.send({ type: "interrupt" }));
  assert.ok(await transmit(channel, { type: "draft", text: "short" }, () => true));
  assert.deepEqual(controls, ["interrupt", "draft"]);
  full = false;
  gate.resolve();
  await tick();
  let bytes = 0;
  while (pending.length) {
    now += 500;
    const batch = pending.splice(0);
    assert.ok(batch.reduce((sum, part) => sum + part.size, 0) <= 32 << 10);
    for (const part of batch) {
      assert.equal(part.offset, bytes);
      bytes += part.size;
      channel.requests.settle(part.request_id, { kind: "transferred" });
    }
    await tick();
  }
  assert.ok(await sent);
  assert.equal(bytes, Buffer.byteLength(JSON.stringify(answer)));
  assert.ok(now - 100 <= 5_000);
  channel.requests.settle(answer.request_id, { kind: "transferred" });
  await reply;
});

for (const multipart of [false, true]) {
  test(`reconnecting during commit blocks the ${multipart ? "final prompt part" : "short prompt"}`, async (t) => {
    disableCompression(t);
    const channel = new MachineLink();
    const writes = [];
    channel.link = { drain() {}, send(message) {
      writes.push(message);
      channel.requests.settle(message.request_id, { kind: "transferred" });
      return true;
    } };
    const text = multipart ? "x".repeat(8192) : "hello";
    const prompt = { type: "prompt", session_id: "s", run_id: "r", archive_seen: 0, text, attachments: [] };
    const commit = Promise.withResolvers();
    const started = Promise.withResolvers();
    const sent = transmit(channel, prompt, () => true, () => { started.resolve(); return commit.promise; });
    await started.promise;
    assert.equal(writes.length > 0, multipart);
    channel.commands = commandLanes(channel);
    commit.resolve(true);
    if (multipart) await assert.rejects(sent, /offline/);
    else assert.equal(await sent, false);
    assert.ok(writes.every((part) => part.type === "command_part" && !part.last));
  });
}

test("a cancelled request or replaced generation cannot finish a partial command", async (t) => {
  disableCompression(t);
  for (const cancel of [true, false]) {
    const channel = new MachineLink();
    const parts = [];
    channel.link = { drain() {}, send(part) { parts.push(part); return true; } };
    const controller = new AbortController();
    const request = archive("x".repeat(128 << 10));
    const { sent, reply } = start(channel, request, controller.signal);
    await tick();
    assert.equal(parts.length, 8);
    assert.ok(parts.every((part) => !part.last && !part.compressed));
    if (cancel) {
      controller.abort();
      await assert.rejects(reply, /cancelled/);
      assert.deepEqual(parts.pop(), { type: "cancel_request", request_id: request.request_id });
    } else {
      channel.commands = commandLanes(channel);
    }
    for (const part of parts.slice()) channel.requests.settle(part.request_id, { kind: "transferred" });
    await assert.rejects(sent, /offline/);
    assert.equal(parts.length, 8);
    channel.requests.settle(request.request_id, { kind: "transferred" });
  }
});

function meeting() {
  const sockets = [];
  return { sockets, open(events) {
    const socket = {
      welcome: () => events.onText('{"type":"welcome"}'),
      pong: () => events.onText('{"type":"pong"}'),
      progress: events.onProgress,
      send() {},
      close() { this.closed = true; },
      closed: false,
      drop: events.onClose,
    };
    sockets.push(socket);
    return socket;
  } };
}

function pool(t) {
  const peer = meeting();
  const transfers = new Transfers(peer);
  t.after(() => transfers.close());
  return { transfers, sockets: peer.sockets };
}

async function sleepingLink(t) {
  const peer = meeting(), statuses = [];
  let now = 1000;
  t.mock.method(Date, "now", () => now);
  const visibility = state => {
    document.visibilityState = state;
    document.dispatchEvent(new Event("visibilitychange"));
  };
  document.visibilityState = "visible";
  const link = createLink({ meeting: peer, onStatus: status => statuses.push(status), onMessage: assert.fail });
  t.after(link.close);
  await tick();
  const [socket] = peer.sockets;
  socket.welcome();
  socket.pong();
  socket.send = t.mock.fn();
  visibility("hidden");
  now += 120_000;
  return { socket, statuses, visibility, peer, link, advance: ms => { now += ms; t.mock.timers.tick(ms); } };
}

for (const timerFirst of [false, true]) {
  test(`return from sleep keeps a healthy socket with the overdue timer ${timerFirst ? "first" : "last"}`, async t => {
    const { socket, statuses, visibility, advance } = await sleepingLink(t);
    document.visibilityState = "visible";
    if (timerFirst) advance(15_000);
    else advance(14_900);
    visibility("visible");
    window.dispatchEvent(new Event("online"));
    window.dispatchEvent(new Event("focus"));
    advance(300);
    assert.equal(socket.send.mock.callCount(), 1);
    socket.pong();
    advance(5000);
    assert.deepEqual(statuses, ["connecting", "online"]);
    assert(!socket.closed);
  });
}

test("a foreground check gets a fresh window and accepts authenticated packet progress", async t => {
  const { socket, visibility, advance } = await sleepingLink(t);
  advance(15_000);
  advance(3900);
  visibility("visible");
  advance(3900);
  socket.progress();
  advance(2000);
  assert(!socket.closed);
  assert.equal(socket.send.mock.callCount(), 2);
});

test("repeated background timer throttling cannot postpone a silent socket forever", async t => {
  const { socket, advance } = await sleepingLink(t);
  advance(15_000);
  advance(9000);
  assert(!socket.closed);
  assert.equal(socket.send.mock.callCount(), 2);
  advance(9000);
  assert(socket.closed);
});

test("a delayed background retry still gives a visible app its full response window", async t => {
  const { socket, visibility, advance } = await sleepingLink(t);
  advance(15_000);
  advance(9000);
  advance(3900);
  visibility("visible");
  advance(3900);
  socket.pong();
  advance(5000);
  assert(!socket.closed);
});

for (const deferred of [false, true]) {
  test(`a background timeout before visibilitychange restarts the foreground check (deferred=${deferred})`, async t => {
    const { socket, visibility, advance } = await sleepingLink(t);
    advance(15_000);
    if (deferred) advance(9000);
    document.visibilityState = "visible";
    advance(6000);
    visibility("visible");
    advance(3900);
    assert.equal(socket.send.mock.callCount(), deferred ? 3 : 2);
    socket.pong();
    advance(5000);
    assert(!socket.closed);
  });
}

test("a silent wake redials once and old replies cannot revive it", async t => {
  const { socket, statuses, peer, visibility, advance } = await sleepingLink(t);
  visibility("visible");
  advance(3000);
  visibility("hidden");
  advance(2000);
  visibility("visible");
  advance(3999);
  assert(!socket.closed);
  advance(2);
  await tick();
  assert(socket.closed);
  assert.equal(peer.sockets.length, 2);
  socket.welcome();
  socket.pong();
  assert.deepEqual(statuses, ["connecting", "online", "offline", "connecting"]);
});

test("closing a restored page cancels its probe and all wake handlers", async t => {
  const { socket, link, peer, advance } = await sleepingLink(t);
  document.visibilityState = "visible";
  window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
  assert.equal(socket.send.mock.callCount(), 1);
  link.close();
  window.dispatchEvent(new Event("focus"));
  advance(60_000);
  assert.equal(peer.sockets.length, 1);
});

test("transfers share a dial and close only after the last user is idle for 20 seconds", async (t) => {
  const { transfers, sockets } = pool(t);
  const hold = Promise.withResolvers();
  const first = transfers.run(async (channel) => channel);
  const second = transfers.run(async (channel) => { await hold.promise; return channel; });
  await tick();
  assert.equal(sockets.length, 1);
  const [socket] = sockets;
  socket.welcome();
  const channel = await first;
  t.mock.timers.tick(20_000);
  assert.ok(channel.online);
  hold.resolve();
  assert.equal(await second, channel);
  t.mock.timers.tick(19_999);
  assert.equal(await transfers.run(async (current) => current), channel);
  t.mock.timers.tick(19_999);
  assert.equal(socket.closed, false);
  t.mock.timers.tick(1);
  assert.equal(socket.closed, true);
  assert.equal(channel.online, false);
});

test("closing transfers abandons pending and active jobs without replay on a new socket", async (t) => {
  const { transfers, sockets } = pool(t);
  const pending = transfers.run(assert.fail);
  transfers.close();
  await assert.rejects(pending, /offline/);
  const send = t.mock.fn(() => true);
  const active = transfers.run((channel) => channel.requests.ask(send));
  await tick();
  const [old, current] = sockets;
  assert.ok(old.closed);
  old.welcome();
  current.welcome();
  await tick();
  current.drop();
  await assert.rejects(active, /offline/);
  t.mock.timers.tick(25_000);
  assert.ok(current.closed);
  assert.equal(send.mock.callCount(), 1);
  assert.equal(sockets.length, 2);
});

test("a synchronous close during the welcome ping leaves the link offline", async (t) => {
  const peer = meeting();
  const statuses = [];
  const link = createLink({ meeting: peer, onStatus: (status) => statuses.push(status), onMessage: assert.fail });
  t.after(link.close);
  await tick();
  const [socket] = peer.sockets;
  socket.send = socket.drop;
  socket.welcome();
  assert.deepEqual(statuses, ["connecting", "offline"]);
  assert.equal(link.send({ type: "ping" }), false);
});

test("link.send returns false when the writer synchronously closes its socket", async (t) => {
  const peer = meeting();
  const link = createLink({ meeting: peer, onStatus() {}, onMessage: assert.fail });
  t.after(link.close);
  await tick();
  const [socket] = peer.sockets;
  socket.welcome();
  assert.equal(link.send({ type: "ping" }), true);
  socket.send = socket.drop;
  assert.equal(link.send({ type: "ping" }), false);
  assert.ok(socket.closed);
});

test("a cancelled background window drains before retry and acknowledges every byte once", async () => {
  const uplink = new Uplink(undefined, "background");
  const file = Buffer.alloc(5900000, "fixture");
  const abort = new AbortController();
  let cursor = 0, peak = 0, pending = 0;
  const ack = [];
  const stopped = uplink.send(file, (_, data) => new Promise((resolve) => {
    pending += data.length;
    ack.push(resolve);
  }), abort.signal);
  await tick();
  assert.ok(ack.length <= 24 && pending > 0 && pending <= 32 << 10);
  abort.abort();
  await assert.rejects(stopped, { name: "AbortError" });
  const retry = uplink.send(file, async (offset, data, end) => {
    pending += data.length;
    peak = Math.max(pending, peak);
    await tick();
    assert.equal(offset, cursor);
    assert.ok(file.subarray(offset, end).equals(data));
    pending -= data.length;
    cursor = end;
  });
  await tick();
  assert.equal(cursor, 0);
  pending = 0;
  for (const resolve of ack) resolve();
  await retry;
  assert.ok(peak <= 24 * (52 << 10));
  assert.equal(cursor, file.length);
});

test("model suggestions follow a thread's harness and provider without creating bindings", async () => {
  const { threadChoices } = await vite.ssrLoadModule("/src/lib/accounts.ts");
  const presets = ["a", "b"].map((id) => ({ machine_id: "m", id, cli: id }));
  const current = { preset_id: "a", provider_id: "p", model: "current", updated_at: 1 };
  const choices = threadChoices("m", presets, [current, { ...current, model: "later", updated_at: 3 },
    { ...current, provider_id: undefined, model: "native", updated_at: 2 },
    { ...current, preset_id: "b", model: "other", updated_at: 4 }], current);
  assert.deepEqual(choices.order, ["b", "a"]);
  assert.equal(choices.provider("a"), "p");
  assert.equal(choices.model("a", "p"), "current");
  assert.equal(choices.model("b", "p"), "other");
  assert.equal(choices.model("a", undefined), "native");
  assert.equal(choices.model("b", undefined), undefined);

  const legacy = { ...presets[0], id: "legacy", env_id: "isolated" };
  const list = [...presets, legacy];
  const sessions = [{ ...current, updated_at: 2 }, { ...current, preset_id: legacy.id }];
  assert.deepEqual(threadChoices("m", list, sessions, sessions[1]).order, ["legacy", "b"]);
  assert.deepEqual(threadChoices("m", list, sessions).order, ["a", "b"]);
});

test("new threads restore explicit machine and harness choices even after background activity", async () => {
  const { threadChoices } = await vite.ssrLoadModule("/src/lib/accounts.ts");
  const presets = [{ id: "c", machine_id: "one", cli: "codex" }, { id: "a", machine_id: "one", cli: "claude" },
    { id: "other", machine_id: "two", cli: "codex" }];
  const saved = [{ preset_id: "c", model: null, effort: "low" },
    { preset_id: "a", provider_id: "local", model: "chosen", effort: "high" }];
  const current = { ...saved[1], provider_id: "original", model: "active" };
  const sessions = [{ preset_id: "other", provider_id: "remote", model: "foreign", updated_at: 1000 },
    { preset_id: "c", provider_id: "old", model: "stale", updated_at: 500 },
    { ...saved[1], model: "background", updated_at: 900 }];
  const empty = threadChoices("one", presets, [...sessions, { preset_id: "a", model: "bot", updated_at: 950 }],
    undefined, []);
  assert.deepEqual(empty.order, ["c", "a"]);
  assert.equal(empty.provider("c"), undefined);
  assert.equal(empty.model("a", undefined), undefined);
  const menu = threadChoices("one", presets, sessions, undefined, saved);
  assert.deepEqual(menu.order, ["c", "a"]);
  assert.equal(menu.provider("c"), undefined);
  assert.equal(menu.model("c", undefined), null);
  assert.equal(menu.model("c", "old"), undefined);
  assert.equal(menu.effort("c"), "low");
  assert.equal(menu.provider("a"), "local");
  assert.equal(menu.model("a", "local"), "chosen");
  assert.equal(menu.provider("other"), undefined);
  assert.equal(menu.model("other", "remote"), undefined);
  const change = threadChoices("one", presets, sessions, current, saved);
  assert.equal(change.provider("a"), "original");
  assert.equal(change.model("a", "original"), "active");
  assert.equal(change.model("a", "local"), "chosen");
  assert.equal(change.provider("c"), undefined);
});

test("background upload reads a file in bounded slices and sends exactly the original bytes", async () => {
  const file = Buffer.alloc(5_900_000, "loom");
  let reads = 0;
  class Counted extends Blob {
    slice(start, end) {
      assert.ok(end - start <= 512 << 10);
      reads++;
      return super.slice(start, end);
    }
  }
  const pump = new Uplink(undefined, "background");
  let cursor = 0;
  await pump.send(new Counted([file]), async (offset, bytes, end) => {
    assert.equal(offset, cursor);
    assert.deepEqual(Buffer.from(bytes), file.subarray(offset, end));
    cursor = end;
  });
  assert.equal(cursor, file.length);
  assert.equal(reads, Math.ceil(file.length / (512 << 10)));
});
