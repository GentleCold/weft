import assert from "node:assert/strict";
import { after, test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

// Use the client's deferred stores with synthetic streams and no device storage.
const solid = new URL("solid.js", import.meta.resolve("solid-js"));
const { flush, createRoot, createSignal } = await import(solid);
const vite = await createServer({
  configFile: false, envDir: false,
  server: { middlewareMode: true, watch: null, hmr: false, ws: false },
  optimizeDeps: { noDiscovery: true },
  resolve: { alias: { "solid-js": fileURLToPath(solid) } },
  plugins: [{
    name: "memory-session",
    load(id) {
      if (id.endsWith("/lib/link.ts")) return "export const createLink = events => events.meeting.open(events)";
      if (id.endsWith("/state/hub.ts")) return "export const targetOf = () => undefined";
      if (id.endsWith("/state/pairing.ts")) return "export const profileKey = key => key";
      if (id.endsWith("/state/edits.ts")) return `
        export const saveEdit = async () => {}, removeEdit = saveEdit;
        export const readEdits = async (restore, read) => restore(await read());
      `;
      if (id.endsWith("/lib/cache.ts")) return `
        export const onClearDownloads = () => {}, readSession = async () => {}, writeSession = async () => "saved";
        export const acceptHistory = readSession, rejectHistory = readSession;
        export const recentSessions = async () => [];
        export const asset = () => ({ read: async () => undefined, write: async () => {} });
      `;
    },
  }],
});
after(() => vite.close());
globalThis.BroadcastChannel = undefined;
globalThis.document = new EventTarget();
globalThis.window = Object.assign(new EventTarget(), { matchMedia: () => ({}), setInterval: () => {} });
const {
  discardLocalDraft, draftMarks, markComposer, restoreDraftMarks, restoreEdits, resolveDraft,
  content, watch, unwatch, setDraft, resumeDraft, preloadRecent, rewind, prompt, closeAll, respond, liveIndex, interrupt,
  runningPlan,
} = await vite.ssrLoadModule("/src/state/sessions.ts");
const { pastPrompts } = await vite.ssrLoadModule("/src/lib/history.ts");

test("Up can extend an in-progress prompt history without losing attachments or repeating positions", () => {
  const row = (ord, route) => ({ ord, body: { kind: "user", text: "again", attachments: [{ name: ord }], route } });
  const recent = pastPrompts([row(13), row(14, { wake_at: 5 }), row(15, { source: "peer" })]);
  let before = 13;
  for (const batch of [[row(11)], [row(11)], Array.from({ length: 12 }, (_, i) => row(i))]) {
    for (const item of pastPrompts(batch, before, 10 - recent.length)) {
      recent.push(item);
      before = item.ord;
    }
  }
  assert.deepEqual(recent.map(({ body }) => body.attachments[0].name), [13, 11, 10, 9, 8, 7, 6, 5, 4, 3]);
});

async function fixture(t, start = 0, drain = () => undefined) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  Object.assign(window, { setTimeout, clearTimeout });
  t.after(() => { closeAll(); flush(); });
  const sent = [];
  let link;
  const target = { machineId: "machine", online: true, meeting: {
    open(events) {
      link = events;
      return { drain, send(message) { sent.push(message); return !events.stalled; }, close() {} };
    },
  } };
  const visit = (id) => watch(id, target, false);
  visit("a");
  visit("b");
  link.onStatus("online");
  await tick();
  const stream = (id) => sent.findLast((m) => m.type === "open" && m.session_id === id).stream;
  const receive = (message, id = "a") => {
    link.onMessage({ type: "update", stream: stream(id), message: { session_id: id, ...message } });
    flush();
  };
  for (const id of ["a", "b"]) {
    receive({ type: "draft", origin: "empty", text: "", attachments: [] }, id);
    receive({ type: "opened", stream: stream(id), window: { start, through: start + 1, unchanged: 0 },
      len: start + 1, items: [{ id: "turn", ord: start, seq: start + 1,
        body: { kind: "user", text: "original", attachments: [] } }] }, id);
  }
  return { sent, link, visit, stream, receive, target, view: content.views.a };
}

test("draft hints track real input, merged stashes and offline clears without retaining text", async (t) => {
  const { receive } = await fixture(t);
  const mark = () => draftMarks().a;
  setDraft("a", "/plan  ");
  flush();
  assert.equal(mark(), undefined);
  setDraft("a", "draft");
  markComposer("a", "machine", { synced: ["r1", "r2"], pending: ["l1"] });
  flush();
  assert.deepEqual(mark(), { owner: "machine", draft: true, stashes: 3, pending: ["l1"], synced: ["r1", "r2"] });
  setDraft("a", "");
  markComposer("a", "machine", { pending: [] });
  flush();
  assert.deepEqual(mark(), { owner: "machine", draft: false, stashes: 2, pending: [], synced: ["r1", "r2"] });
  markComposer("a", "machine", { synced: [], pending: [] });
  flush();
  assert.equal(mark(), undefined);
  receive({ type: "draft", origin: "remote", text: "shared", attachments: [] }, "b");
  assert.equal(draftMarks().b.draft, true);
  receive({ type: "draft", origin: "sent", text: "", attachments: [] }, "b");
  setDraft("b", "local edit on a known revision");
  markComposer("offline", "machine", { pending: ["l1"] });
  markComposer("empty", "machine", { pending: [] });
  markComposer("retry", "machine", { pending: ["saved", "new"] });
  restoreDraftMarks({
    retry: { owner: "machine", draft: false, stashes: 1, pending: ["saved"], synced: ["saved"] },
    offline: { owner: "machine", draft: false, stashes: 2, pending: [], synced: ["r1", "r2"] },
    empty: { owner: "machine", draft: false, stashes: 1, pending: ["gone"], synced: [] },
    a: { owner: "machine", draft: true, stashes: 2, pending: [], synced: ["r1", "r2"] },
    b: { owner: "machine", draft: false, stashes: 2, pending: [], synced: ["r1", "r2"] },
  });
  flush();
  assert.equal(draftMarks().retry.stashes, 2);
  markComposer("retry", "machine", { pending: ["new"], synced: ["new"] });
  flush();
  markComposer("retry", "machine", { pending: ["new"] });
  flush();
  assert.equal(draftMarks().retry.stashes, 1);
  assert.equal(draftMarks().offline.stashes, 3);
  markComposer("offline", "machine", { receipt: { key: "l1", saved: true } });
  markComposer("offline", "machine", { pending: [] });
  flush();
  assert.equal(draftMarks().offline.stashes, 3);
  markComposer("offline", "machine", { receipt: { key: "l1", saved: false } });
  flush();
  assert.equal(draftMarks().offline.stashes, 2);
  assert.equal(draftMarks().empty, undefined);
  assert.equal(draftMarks().a, undefined);
  assert.deepEqual(draftMarks().b, { owner: "machine", draft: true, stashes: 2, pending: [], synced: ["r1", "r2"] });
});

test("discarding a restored draft without a live machine keeps only its stash count", async (t) => {
  await fixture(t);
  const id = "detached";
  await restoreEdits(async () => ({ id, owner: "away", text: "pending", files: [], waiting: [] }));
  markComposer(id, "away", { synced: ["stash"] });
  flush();
  assert.equal(draftMarks()[id].draft, true);
  discardLocalDraft(id);
  flush();
  assert.deepEqual(draftMarks()[id], { owner: "away", draft: false, stashes: 1, pending: [], synced: ["stash"] });
});

test("an approved move rebinds the local draft without moving the previous machine's tray", async (t) => {
  const { target, receive } = await fixture(t);
  setDraft("a", "pending");
  markComposer("a", "machine", { synced: ["stash"] });
  flush();
  let next;
  watch("a", { ...target, machineId: "new", meeting: {
    open(events) { next = events; return target.meeting.open(events); },
  } }, false);
  next.onStatus("online");
  await tick();
  receive({ type: "draft", origin: "new", text: "remote", attachments: [] });
  assert.equal(draftMarks().a.owner, "machine");
  assert.equal(content.views.a.conflict.moved, true);
  resolveDraft("a", true);
  flush();
  assert.deepEqual(draftMarks().a, { owner: "new", draft: true, stashes: 0, pending: [], synced: [] });
});

for (const next of ["", "newer"]) {
  test(`a lost final part receipt preserves a local ${next ? "edit" : "clear"} after reconnect`, async (t) => {
    const { link, sent, view, receive } = await fixture(t);
    const compression = globalThis.CompressionStream;
    globalThis.CompressionStream = undefined;
    t.after(() => { globalThis.CompressionStream = compression; });
    const first = "x".repeat(7500);
    setDraft("a", first);
    flush();
    resumeDraft("a");
    await tick();
    const parts = sent.filter((m) => m.type === "command_part");
    assert.ok(parts.length > 1 && parts.at(-1).last);
    for (const { request_id } of parts.slice(0, -1)) {
      link.onMessage({ type: "response", request_id, reply: { kind: "transferred" } });
    }
    const { origin } = liveIndex("a").sendingDraft;
    setDraft("a", next);
    flush();
    link.onStatus("connecting");
    await tick();
    assert.deepEqual(liveIndex("a").sendingDraft, { origin });
    link.onStatus("online");
    await tick();
    receive({ type: "draft", origin, text: first, attachments: [] });
    receive({ type: "attention", state: "idle", run_id: "test", usage: {} });
    assert.equal(view.draft, next);
    assert.ok(!view.conflict);
    const retry = sent.findLast((m) => m.type === "draft");
    assert.equal(retry.text, next);
    assert.equal(retry.base, origin);
    receive({ type: "draft", origin: retry.origin, attachments: [] });
    assert.equal(liveIndex("a").unsentDraft, null);
  });
}

test("a failed control and a stale rejection cannot retire a different draft", async (t) => {
  const { sent, stream, receive, view } = await fixture(t);
  const original = stream("a");
  setDraft("a", "first");
  flush();
  resumeDraft("a");
  const { origin } = liveIndex("a").sendingDraft;
  setDraft("a", "next");
  receive({ type: "error", text: "stop failed" });
  receive({ type: "draft_rejected", origin: "obsolete", text: "old error" });
  receive({ type: "draft", origin, attachments: [] });
  await tick();
  assert.equal(stream("a"), original);
  assert.equal(view.draft, "next");
  const second = sent.findLast((m) => m.type === "draft");
  assert.equal(second.base, origin);
  receive({ type: "draft_rejected", origin: second.origin, text: "cannot save" });
  assert.equal(view.error, "cannot save");
  assert.equal(liveIndex("a").sendingDraft, undefined);
  assert.equal(liveIndex("a").unsentDraft, "next");
});

test("evicting a draft drops old text and retries a missing receipt in the background", async (t) => {
  const { sent, receive, target, stream } = await fixture(t);
  preloadRecent(() => target);
  setDraft("a", "x".repeat(1_800_000));
  flush();
  resumeDraft("a");
  const { origin } = liveIndex("a").sendingDraft;
  setDraft("a", "short");
  flush();
  document.hidden = true;
  unwatch("a");
  document.hidden = false;
  await tick();
  const original = stream("a");
  assert.deepEqual(liveIndex("a").sendingDraft, { origin });
  assert.equal(liveIndex("a").ords.size, 0);
  receive({ type: "draft", origin: "empty", text: "", attachments: [] });
  receive({ type: "draft", origin: "missing", attachments: [] });
  t.mock.timers.tick(1100);
  await tick();
  const open = sent.findLast((m) => m.type === "open" && m.session_id === "a");
  assert.notEqual(open.stream, original);
  assert.equal(open.background, "draft");
  receive({ type: "draft", origin: "empty", text: "", attachments: [] });
  assert.equal(sent.findLast((m) => m.type === "draft").text, "short");
});

test("draft receipts reuse the exact submission while a newer revision is still being typed", async (t) => {
  const { sent, view, receive } = await fixture(t);
  const write = (text) => {
    setDraft("a", text);
    flush();
    resumeDraft("a");
  };
  const edits = () => sent.filter(({ type }) => type === "draft");
  write("first");
  write("second");
  assert.equal(edits().length, 1);
  receive({ type: "draft", origin: edits()[0].origin, attachments: [] });
  assert.equal(view.draft, "second");
  assert.equal(edits().length, 2);
  assert.equal(edits()[1].base, edits()[0].origin);
  receive({ type: "draft", origin: edits()[1].origin, attachments: [] });
  assert.equal(view.draft, "second");
  assert.equal(liveIndex("a").unsentDraft, null);
  write("");
  receive({ type: "draft", origin: edits()[2].origin, attachments: [] });
  assert.equal(view.draft, "");
  assert.equal(liveIndex("a").unsentDraft, null);
  receive({ type: "draft", origin: "peer", text: "another device", attachments: [] });
  assert.equal(view.draft, "another device");
});

test("a compact draft receipt with no matching edit retains both typing and the cursor", async (t) => {
  const { sent, receive, view, stream } = await fixture(t);
  const original = stream("a");
  setDraft("a", "keep my text");
  flush();
  receive({ type: "draft", origin: "missing", attachments: [] });
  await tick();
  assert.notEqual(stream("a"), original);
  assert.equal(sent.findLast((m) => m.type === "open").after, 1);
  assert.equal(view.items[0].id, "turn");
  assert.equal(view.draft, "keep my text");
  receive({ type: "draft", origin: "new", text: "remote", attachments: [] });
  assert.equal(view.draft, "keep my text");
  assert.equal(view.conflict.text, "remote");
});

test("fifty unanswered submissions do not retain fifty large transcripts", async (t) => {
  const { sent, link, visit, receive } = await fixture(t);
  const ids = Array.from({ length: 50 }, (_, i) => "pending-" + i);
  const tasks = [];
  const text = "x".repeat(4 << 20);
  for (const id of ids) {
    visit(id);
    await tick();
    receive({ type: "opened", window: { start: 0, unchanged: 0, through: 1 }, len: 1, items: [
      { id: "reply", ord: 0, seq: 1, body: { kind: "agent", text, done: true } },
    ] }, id);
    receive({ type: "attention", state: "needs_input", turn: "turn", usage: {} }, id);
    receive({ type: "controls", order: [2], items: [
      { id: "form", seq: 2, body: { kind: "question", text: "confirm" } },
    ] }, id);
    tasks.push(respond(id, "form", { text: "answer for " + id }));
    unwatch(id);
    flush();
  }
  const questions = sent.filter((m) => m.type === "respond");
  assert.equal(questions.length, ids.length);
  const resident = ids.filter((id) => content.views[id]?.items.length);
  assert.ok(resident.length > 0 && resident.length <= 14);
  assert.equal(liveIndex(ids[0]).ords.size, 0);
  // Revisit before receipt. The delay must neither resend the question
  // nor allow another one to run over the pending revision.
  visit(ids[0]);
  await tick();
  assert.equal(sent.filter((m) => m.type === "respond").length, ids.length);
  for (const [i, m] of questions.entries().toArray().reverse()) {
    assert.equal(m.response.text, "answer for " + ids[i]);
    link.onMessage({ type: "response", request_id: m.request_id, reply: { kind: i % 3 ? "submitted" : "failed" } });
  }
  await Promise.all(tasks);
  flush();
  assert.ok(content.views[ids[0]]);
  assert.equal(liveIndex(ids[1]), undefined);
  assert.ok(ids.filter((id) => content.views[id]).length <= resident.length + 1);
});

test("a long rewind survives leaving the pane and preserves newer typing", async (t) => {
  const { sent, visit, receive, view } = await fixture(t);
  const epoch = view.epoch;
  assert.ok(rewind("a", "turn"));
  assert.equal(rewind("a", "turn"), false);
  flush();
  document.hidden = true;
  unwatch("a");
  document.hidden = false;
  t.mock.timers.tick(60_000);
  assert.ok(rewind("b", "turn"));
  visit("a");
  flush();
  assert.equal(content.views.a, view);
  assert.ok(view.rewinding);
  assert.equal(view.epoch, epoch);
  assert.equal(view.items[0].id, "turn");
  assert.deepEqual(sent.filter((m) => m.type === "rewind").map((m) => m.session_id), ["a", "b"]);
  setDraft("a", "new typing");
  assert.equal(prompt("a", "new typing", [], "queue", true), false);
  t.mock.timers.tick(500);
  receive({ type: "draft", origin: "restored", text: "original", attachments: [] });
  assert.ok(view.rewinding);
  receive({ type: "cut", len: 0 });
  assert.ok(!view.rewinding);
  assert.equal(view.error, "");
  assert.equal(view.items.length, 0);
  assert.equal(view.draft, "new typing");
  assert.equal(view.conflict.text, "original");
  assert.ok(content.views.b.rewinding);
});

test("a cut before the retained range reopens without replaying the rewind", async (t) => {
  const { sent, receive, stream, view } = await fixture(t, 50000);
  const original = stream("a");
  assert.ok(rewind("a", "older"));
  receive({ type: "cut", len: 0 });
  await tick();
  assert.ok(!view.rewinding);
  assert.notEqual(stream("a"), original);
  assert.equal(rewind("a", "older"), false);
  receive({ type: "opened", stream: stream("a"), window: { start: 0, through: 50001, unchanged: 0 },
    len: 0, items: [] });
  receive({ type: "draft", origin: "restored", text: "older", attachments: [{ name: "file", marker: "[file]" }] });
  assert.equal(view.draft, "older[file]");
  assert.equal(view.draftFiles[0].name, "file");
  assert.equal(sent.filter((m) => m.type === "rewind").length, 1);
});

test("command rejection and reconnect release the guard without retrying", async (t) => {
  const { sent, link, receive, view } = await fixture(t);
  assert.ok(rewind("a", "turn"));
  receive({ type: "error", key: "other", text: "prompt rejected" });
  assert.ok(view.rewinding);
  receive({ type: "error", text: "checkpoint unavailable" });
  assert.ok(!view.rewinding);
  assert.equal(view.error, "checkpoint unavailable");
  assert.ok(rewind("a", "turn"));
  assert.ok(rewind("b", "turn"));
  document.hidden = true;
  unwatch("b");
  document.hidden = false;
  link.onStatus("connecting");
  flush();
  assert.ok(!view.rewinding);
  assert.equal(content.views.b, undefined);
  link.onStatus("online");
  await tick();
  assert.equal(rewind("a", "turn"), false);
  assert.equal(sent.filter((m) => m.type === "rewind").length, 3);
});

test("failed sends leave no pending action and a shorter snapshot can stand in for a cut", async (t) => {
  const { link, receive, stream, view } = await fixture(t);
  link.stalled = true;
  assert.equal(rewind("a", "turn"), false);
  flush();
  assert.ok(!view.rewinding && view.error);
  link.stalled = false;
  assert.ok(rewind("a", "turn"));
  receive({ type: "opened", stream: stream("a"), window: { start: 0, through: 1, unchanged: 0 }, len: 0, items: [] });
  assert.ok(!view.rewinding && !view.error);
  setDraft("a", "new");
  assert.equal(rewind("a", "turn"), false);
  receive({ type: "draft", origin: "restored", text: "original", attachments: [] });
  assert.equal(view.draft, "new");
  assert.equal(view.conflict.text, "original");
});

test("stop and insert feedback follows one turn and never repeats an interruption", async (t) => {
  const { link, view, sent, receive } = await fixture(t);
  const attention = (turn, state = "running") =>
    receive({ type: "attention", run_id: "run", turn, usage: {}, state, through: 1 });
  const stops = () => sent.filter((m) => m.type === "interrupt");
  attention("first");
  interrupt("a", "queued");
  interrupt("a");
  flush();
  assert.equal(view.stopping.next, "queued");
  assert.equal(stops().length, 1);
  assert.equal(stops()[0].turn, "first");
  attention("first", "needs_input");
  assert.equal(view.stopping.next, "queued");
  attention("next");
  assert.ok(!view.stopping);
  t.mock.timers.tick(14_000);
  flush();
  assert.equal(view.error, "");
  interrupt("a");
  flush();
  assert.ok(view.stopping);
  receive({ type: "error", key: "another", text: "other prompt" });
  assert.ok(view.stopping);
  receive({ type: "error", text: "stop failed" });
  assert.ok(!view.stopping);
  interrupt("a");
  t.mock.timers.tick(12_001);
  flush();
  assert.ok(!view.stopping && view.error);
  attention("next", "idle");
  assert.equal(view.error, "");
  attention("third");
  interrupt("a");
  link.onStatus("connecting");
  flush();
  assert.ok(!view.stopping);
  assert.deepEqual(stops().map((m) => m.turn), ["first", "next", "next", "third"]);
});

test("taking a stash waits for the shared draft and never overwrites another edit", async (t) => {
  const { takeStash } = await vite.ssrLoadModule("/src/state/sessions.ts");
  const { sent, target, receive, link, view } = await fixture(t);
  preloadRecent(() => target);
  const key = "a".repeat(32);
  const requests = () => sent.filter(m => m.query?.kind === "stash");
  const pending = takeStash("a", "run", key);
  await tick();
  const [request] = requests();
  assert.deepEqual(request.query.edit, { kind: "take", base: "empty" });
  link.onMessage({ type: "response", request_id: request.request_id, reply: { kind: "stash_changed" } });
  await tick();
  assert.equal(view.draft, "");
  receive({ type: "draft", text: "restored", origin: "after", attachments: [] });
  assert.equal(await pending, true);
  assert.equal(view.draft, "restored");
  assert.equal(await takeStash("a", "run", key), false);
  assert.equal(requests().length, 1);
});

test("delayed stash writes cannot clear a new edit, a remote draft or a conflict", async (t) => {
  const { draftGuard } = await vite.ssrLoadModule("/src/state/sessions.ts");
  const { receive } = await fixture(t);
  const empty = draftGuard("a");
  receive({ type: "draft", text: "remote", origin: "next", attachments: [] });
  assert.equal(empty(), false);
  setDraft("a", "mine");
  const local = draftGuard("a");
  assert.ok(local());
  setDraft("a", "mine");
  assert.equal(local(), false);
  const next = draftGuard("a");
  receive({ type: "draft", text: "elsewhere", origin: "other", attachments: [] });
  assert.equal(next(), false);
});

test("empty completions do not split steps or take the last answer's usage", async (t) => {
  const { receive } = await fixture(t, 125);
  const { createTranscript } = await vite.ssrLoadModule("/src/state/transcript.ts");
  const { stepRuns } = await vite.ssrLoadModule("/src/lib/steps.ts");
  const timeline = createRoot((dispose) => {
    t.after(dispose);
    return createTranscript("a", () => undefined);
  });
  let seq = 126;
  const put = (ord, body, fields) => receive({ type: "upsert", items: [
    { id: ord === 125 ? "turn" : String(ord), ord, seq: ++seq, body, ...fields },
  ] });
  const reply = (text, done = true) => ({ kind: "agent", text, done });
  const thought = { kind: "thought", text: "**Checking**", done: true };
  const page = () => timeline.page(125, 200);
  const shown = () => page().items.map((row) => row.ord);
  put(125, { kind: "user", text: "Test", attachments: [], stats: { usage: { input: 17 } } });
  put(126, thought);
  put(127, reply("", false));
  assert.deepEqual(shown(), [125, 126, 127]);
  put(127, reply(""));
  put(128, { kind: "tool", tool: "search", status: "done", label: "", diffs: [] });
  put(129, reply(" \n\t"));
  put(130, thought);
  put(131, reply("Ready"));
  for (let ord = 132; ord < 163; ord++) put(ord, reply(""));
  const { items, parts } = page();
  const run = stepRuns(items, parts).get(126);
  assert.deepEqual(run.positions, [126, 130]);
  assert.deepEqual(run.tools, [["search", 1]]);
  assert.equal(timeline.position("127"), 127);
  assert.equal(timeline.facts(131).stats.usage.input, 17);
  assert.equal(timeline.boundary(125, 162), 125);
  assert.deepEqual(shown().filter(ord => timeline.item(ord).body.kind === "agent"), [131]);
  put(162, reply(""), { source_bytes: 200000 });
  assert.equal(shown().at(-1), 162);
  assert.equal(timeline.facts(162).stats.usage.input, 17);
});

test("thought headings hide paired Markdown marks without stripping literal operators", async () => {
  const { briefOf, thoughtTitle } = await vite.ssrLoadModule("/src/lib/steps.ts");
  assert.equal(thoughtTitle("\n**Checking**\r\n\r\nDetails"), "Checking");
  assert.equal(briefOf({ body: { kind: "thought", text: "## __测试__\n正文" } }), "测试");
  for (const line of ["x ** y", "**unfinished", "**a** and **b**", "##tag", "** a **", "****"]) {
    assert.equal(thoughtTitle(line), line);
  }
});

test("steps join across blocks but progress and steering start a new group", async () => {
  const { StepIndex, stepRuns } = await vite.ssrLoadModule("/src/lib/steps.ts");
  const index = new StepIndex(), ords = new Map(), rows = [];
  const put = body => {
    const ord = rows.length;
    const row = { id: String(ord), ord, body };
    index.put(row, undefined, ords);
    ords.set(row.id, ord);
    rows.push(row);
  };
  const tool = { kind: "tool", tool: "execute", status: "done", diffs: [], label: "" };
  put({ kind: "user" });
  for (let i = 0; i < 130; i++) put(tool);
  put({ kind: "agent", text: "Working" });
  put({ kind: "user", route: { mode: "steer" } });
  put({ ...tool, status: "failed" });
  put({ ...tool, status: "failed", label: "test" });
  put({ kind: "user" });
  put(tool);
  const { items, parts } = index.page(rows, 0, rows.length);
  const runs = stepRuns(items, parts);
  assert.deepEqual(runs.get(1).tools, [["execute", 130]]);
  assert.deepEqual(runs.get(1).positions, []);
  assert.deepEqual(runs.get(133).tools, [["execute", 2]]);
  assert.deepEqual(runs.get(133).positions, [134]);
  assert.equal(runs.get(134), runs.get(133));
  assert.equal(runs.get(131), undefined);
  assert.deepEqual(runs.get(136).positions, []);
  assert.deepEqual(runs.get(136).tools, [["execute", 1]]);
  assert.equal(runs.current, runs.get(136));
  assert.equal(stepRuns(items.slice(0, -1), parts).current, undefined);
});

test("the rail includes insertions and excludes automated and nested messages across cuts", async () => {
  const { StepIndex } = await vite.ssrLoadModule("/src/lib/steps.ts");
  const steps = new StepIndex(), ords = new Map(), rows = [];
  const put = (ord, body, parent) => {
    const item = { id: String(ord), ord, body, parent };
    steps.put(item, rows[ord], ords);
    rows[ord] = item;
    ords.set(item.id, ord);
  };
  const user = { kind: "user" };
  const agent = { kind: "tool", agent: {}, status: "running", diffs: [] };
  put(0, user);
  put(1, agent);
  put(2, { ...user, route: { mode: "steer" } });
  put(3, { ...user, route: { mode: "interrupt" } });
  put(4, { ...user, route: { wake_at: 0 } });
  put(5, { ...user, route: { source: "other" } });
  put(6, user, "1");
  put(7, agent, "1");
  put(8, { ...agent, status: "background" });
  assert.deepEqual(steps.prompts, [0, 2, 3]);
  assert.deepEqual(steps.agents, [1, 8]);
  put(1, { ...agent, status: "done" });
  assert.deepEqual(steps.agents, [8]);
  assert.deepEqual(steps.inside(rows, ords)("1").positions, [6, 7]);
  put(8, { ...agent, status: "failed" });
  assert.deepEqual(steps.agents, []);
  put(8, agent);
  steps.cut(3, ords);
  assert.deepEqual(steps.prompts, [0, 2]);
  assert.deepEqual(steps.agents, []);
});

test("only the latest plan of each running agent shows progress", async (t) => {
  const { view, receive, link } = await fixture(t, 100);
  const setState = (state, turn = "turn") => receive({ type: "attention", state, usage: {}, turn, run_id: "run" });
  const plan = (ord, parent) => ({
    id: "plan" + ord, ord, seq: ord + 1, parent, body: { kind: "plan", steps: [{ status: "active", text: "Build" }] },
  });
  const running = (index) => runningPlan("a", view.items[index]);
  setState("running");
  receive({ type: "upsert", items: [plan(101)] });
  assert.equal(running(1), true);
  receive({ type: "upsert", items: [plan(102), plan(103, "child")] });
  receive({ type: "controls", order: [18], items: [{ id: "child", ord: 17, seq: 18,
    body: { kind: "tool", label: "Test", status: "running", agent: {}, diffs: [] } }] });
  assert.deepEqual([1, 2, 3].map(running), [false, true, true]);
  receive({ type: "controls", order: [], items: [] });
  assert.equal(running(3), false);
  setState("needs_input");
  assert.equal(running(2), false);
  setState("idle");
  assert.equal(running(2), false);
  receive({ type: "upsert", items: [
    { id: "next", ord: 104, seq: 105, body: { kind: "user", text: "next", attachments: [] } },
  ] });
  setState("running", "next");
  assert.equal(running(2), false);
  receive({ type: "upsert", items: [plan(105)] });
  assert.equal(running(5), true);
  link.onStatus("connecting");
  flush();
  assert.equal(running(5), false);
});

test("nested plans follow their launcher and its top-level agent", async (t) => {
  const { view, receive } = await fixture(t, 100);
  const tool = { kind: "tool", label: "Test", status: "running", agent: {}, diffs: [] };
  const child = { id: "inner", ord: 101, seq: 102, parent: "outer", body: tool };
  receive({ type: "controls", order: [18], items: [{ id: "outer", ord: 17, seq: 18, body: tool }] });
  receive({ type: "upsert", items: [child, { id: "plan", ord: 102, seq: 103, parent: "inner",
    body: { kind: "plan", steps: [{ status: "active", text: "Check" }] } }] });
  const running = () => runningPlan("a", view.items[2]);
  assert.equal(running(), true);
  receive({ type: "upsert", items: [{ ...child, seq: 104, body: { ...tool, status: "done" } }] });
  assert.equal(running(), false);
  receive({ type: "upsert", items: [{ ...child, seq: 105, body: { ...tool, status: "background" } }] });
  assert.equal(running(), true);
  receive({ type: "controls", order: [], items: [] });
  assert.equal(running(), false);
});

test("a launcher before the live window is not a question and retires independently", async (t) => {
  const { view, receive, sent } = await fixture(t, 1000);
  const launcher = { id: "child", ord: 17, seq: 18, body: { kind: "tool", label: "Test", status: "running", agent: {}, diffs: [] } };
  const form = { id: "ask", ord: 20, seq: 21, body: { kind: "question", answers: null } };
  receive({ type: "attention", state: "running", usage: {}, turn: "turn", run_id: "run" });
  receive({ type: "controls", order: [21, 18], items: [form, launcher] });
  assert.deepEqual([...view.attention].map((item) => item.id), ["ask"]);
  assert.deepEqual([...view.activeAgents].map((item) => item.id), ["child"]);
  const { createTranscript } = await vite.ssrLoadModule("/src/state/transcript.ts");
  const timeline = createRoot((dispose) => {
    t.after(dispose);
    return createTranscript("a", () => undefined);
  });
  const body = { kind: "tool", status: "running", tool: "execute", label: "Tests", diffs: [] };
  receive({ type: "upsert", items: [{ id: "running", ord: 1001, seq: 1002, parent: "child", body }] });
  assert.equal(timeline.position("child"), undefined);
  assert.equal(timeline.children()("child").active.call.id, "running");
  assert.deepEqual(timeline.page(1000, 1002).items.map((item) => item.id), ["turn"]);
  const cursor = view.positionsAt;
  for (let i = 0; i < 30; ++i) receive({ type: "append", item_id: "old", seq: 1003 + i, text: "." });
  assert.equal(view.positionsAt, cursor);
  assert.equal(view.earlier, 1032);
  await respond("a", "child", { text: "no" });
  assert.equal(sent.some((m) => m.type === "respond"), false);
  receive({ type: "controls", order: [21], items: [] });
  assert.equal(view.activeAgents.length, 0);
  assert.equal(view.attention[0].id, "ask");
});

test("progress, skill and remote cards keep the next tool stack in chronological order", async () => {
  const { StepIndex, stepRuns } = await vite.ssrLoadModule("/src/lib/steps.ts");
  const index = new StepIndex(), ords = new Map(), rows = [];
  function put(body, ord = rows.length) {
    const item = { id: String(ord), ord, body };
    index.put(item, rows[ord], ords);
    ords.set(item.id, ord);
    rows[ord] = item;
    return ord;
  }
  const call = (tool, status = "done") => ({ kind: "tool", tool, status, diffs: [], label: "" });
  const runs = () => {
    const { items, parts } = index.page(rows, 0, rows.length);
    return stepRuns(items, parts);
  };
  const current = () => runs().current;
  const progress = () => index.toolActivity(0, ord => rows[ord], runs().activityFrom);
  put({ kind: "user" });
  for (let i = 0; i < 9; i++) put(call("execute"));
  put(call("search"));
  put(call("read"));
  assert.deepEqual(progress(), { count: 11, call: undefined });
  assert.deepEqual(current().tools, [["execute", 9], ["search", 1], ["read", 1]]);
  assert.deepEqual(current().positions, []);
  assert.equal(current().thought, false);
  put({ kind: "agent", text: "First result", done: true });
  assert.equal(current(), undefined);
  put(call("read"));
  assert.equal(progress().count, 1);
  put(call("skill"));
  assert.equal(current(), undefined);
  put(call("search"));
  assert.equal(progress().count, 1);
  put({ kind: "permission", proposal: { action: "remote", record: { ticket: { request: { kind: "list" } } } } });
  assert.equal(current(), undefined);
  const thought = put({ kind: "thought", text: "Reviewing", done: true });
  assert.equal(current().thought, true);
  assert.deepEqual(current().positions, [thought]);
  const command = put(call("execute", "running"));
  const read = put(call("read", "running"));
  assert.equal(progress().call.tool, "read");
  assert.equal(progress().count, 2);
  put(call("read"), read);
  assert.equal(progress().call.tool, "execute");
  put(call("execute", "failed"), command);
  assert.deepEqual(progress(), { count: 2, call: undefined });
  assert.deepEqual(current().tools, [["execute", 1], ["read", 1]]);
  put(call("read", "running"));
  put({ kind: "agent", text: "Another update", done: true });
  assert.equal(current(), undefined);
  assert.equal(progress().count, 1);
  assert.equal(progress().call.tool, "read");
  const next = put({ kind: "user" });
  assert.equal(current(), undefined);
  assert.equal(index.toolActivity(next, ord => rows[ord]), undefined);
});

test("the live tool follows progress, completion out of order and turn boundaries", async () => {
  const { StepIndex } = await vite.ssrLoadModule("/src/lib/steps.ts");
  const index = new StepIndex(), ords = new Map(), rows = [];
  function put(ord, body) {
    const item = { id: String(ord), ord, body };
    index.put(item, rows[ord], ords);
    ords.set(item.id, ord);
    rows[ord] = item;
  }
  const call = { kind: "tool", tool: "execute", status: "running", diffs: [], label: "" };
  put(0, call);
  for (let i = 1; i < 128; i++) put(i, { ...call, status: "done" });
  put(128, { kind: "agent", text: "Progress" });
  put(129, { ...call, tool: "search" });
  put(130, { kind: "user", route: { mode: "steer" } });
  const activity = first => index.toolActivity(first, ord => rows[ord]);
  assert.equal(activity(0).call.id, "129");
  assert.equal(activity(0).count, 129);
  const latestGroup = () => index.toolActivity(0, ord => rows[ord], 129);
  assert.equal(latestGroup().count, 1);
  assert.equal(latestGroup().call.id, "129");
  assert.equal(latestGroup().call.earlier, false);
  put(129, { ...call, tool: "search", status: "done" });
  assert.equal(latestGroup().call.id, "0");
  assert.equal(latestGroup().call.earlier, true);
  assert.equal(latestGroup().count, 1);
  for (let i = 131; i < 170; i++) put(i, { kind: "agent", text: "Progress" });
  const start = index.boundary(0, 169);
  assert.ok(start > 0);
  assert.ok(index.page(rows, start, rows.length).items.every(item => item.ord >= start));
  assert.equal(activity(0).call.id, "0");
  assert.equal(activity(0).count, 129);
  put(0, { ...call, status: "failed" });
  assert.equal(activity(0).call, undefined);
  put(170, call);
  put(171, { kind: "user" });
  assert.equal(activity(171), undefined);
  put(172, call);
  assert.equal(activity(171).count, 1);
  put(173, { ...call, label: "next" });
  put(173, { ...call, label: "updated" });
  assert.equal(activity(171).count, 2);
  put(173, { ...call, status: "done" });
  assert.equal(activity(171).call.id, "172");
  assert.equal(activity(171).count, 2);
  index.cut(172, ords);
  assert.equal(activity(0).call.id, "170");
  assert.equal(activity(0).count, 130);
});

test("subagents count anonymous failures and keep nested work and labeled failures inspectable", async () => {
  const { StepIndex } = await vite.ssrLoadModule("/src/lib/steps.ts");
  const steps = new StepIndex(), ords = new Map(), rows = [];
  const inside = steps.inside(rows, ords);
  function put(ord, parent, body) {
    const item = { id: String(ord), parent, ord, body };
    steps.put(item, rows[ord], ords);
    ords.set(item.id, ord);
    rows[ord] = item;
  }
  const call = { kind: "tool", tool: "execute", status: "done", diffs: [], label: "" };
  put(0, undefined, { ...call, agent: {} });
  put(1, undefined, { ...call, agent: {} });
  for (let i = 2; i < 202; i++) put(i, "0", call);
  put(202, "0", { ...call, status: "running" });
  put(203, "0", { ...call, status: "running", tool: "read" });
  put(204, "1", { ...call, status: "running" });
  assert.equal(inside("0").active.call.id, "203");
  assert.equal(inside("0").last, 203);
  assert.equal(inside("1").active.call.id, "204");
  assert.equal(inside("1").active.count, 1);
  assert.equal(steps.toolActivity(0, ord => rows[ord]), undefined);
  assert.deepEqual(inside("0").positions, []);
  assert.deepEqual(inside("0").tools, [["execute", 201], ["read", 1]]);
  put(203, "0", { ...call, tool: "read" });
  assert.equal(inside("0").active.call.id, "202");
  assert.equal(inside("0").active.count, 202);
  put(202, "0", { ...call, status: "failed" });
  put(205, "0", { kind: "agent", text: "Notes" });
  put(206, "0", { ...call, tool: "skill", label: "review" });
  put(207, "0", { kind: "question", answers: null });
  assert.deepEqual(inside("0").positions, [205, 206]);
  assert.deepEqual(inside("0").tools, [["execute", 201], ["read", 1]]);
  put(202, "0", { ...call, status: "failed", label: "test" });
  assert.deepEqual(inside("0").positions, [202, 205, 206]);
  assert.deepEqual(inside("0").tools, [["execute", 200], ["read", 1]]);
  assert.equal(inside("0").active, undefined);
  put(208, "2", { kind: "agent", text: "Nested reply" });
  put(209, "0", call);
  assert.equal(inside("0").last, 209);
  assert.equal(inside("0").positions.at(-1), 206);
  assert.deepEqual(inside("0").positions, [2, 202, 205, 206]);
  put(204, "0", call);
  assert.equal(inside("1"), undefined);
  steps.cut(204, ords);
  assert.deepEqual(inside("0").positions, [202]);
  assert.deepEqual(inside("0").tools, [["execute", 200], ["read", 1]]);
});

test("custom context limits stop at one million tokens", async () => {
  const { tokenLimit } = await vite.ssrLoadModule("/src/lib/context.ts");
  assert.equal(tokenLimit("1000000"), 1_000_000);
  for (const value of ["1000001", "0", "3.5", "1e10"]) assert.equal(tokenLimit(value), undefined);
});

test("Antigravity companions keep their answer indices and never hide protected fields", async () => {
  const { questionRows, questionIntro } = await vite.ssrLoadModule("/src/lib/steps.ts");
  const choice = { text: "Pick", optional: true, restricted: true, options: [{ label: "Apple, red" }], other_index: 1 };
  const extra = { text: "Other", optional: true, options: [] };
  const group = [choice, extra, { ...choice, multi: true, other_index: 3 }, extra];
  assert.deepEqual(questionRows(group).map(r => [r.at, r.input]), [[0, 1], [2, 3]]);
  assert.equal(questionIntro("The agent has 2 questions.", group), "");
  assert.equal(questionIntro("Read these first", group), "Read these first");
  for (const change of [{ optional: false }, { secret: true }, { site: "example" }, { restricted: true }]) {
    assert.equal(questionRows([choice, { ...extra, ...change }]).length, 2);
  }
  assert.deepEqual(questionRows([choice, extra, choice]).map(r => r.input), [1, 2]);
  assert.equal(questionRows([{ ...choice, other_index: 55 }, extra]).length, 2);
});

test("async questions suppress an echoed bullet list and retain additional guidance", async () => {
  const { questionIntro } = await vite.ssrLoadModule("/src/lib/steps.ts");
  const questions = [{ text: "Which module?", options: [{ label: "A" }, { label: "B" }] }];
  const echoed = "Which module?\n\n- A\n- B";
  assert.equal(questionIntro(echoed, questions), "");
  assert.equal(questionIntro("Which module?", questions), "");
  const instruction = "Review the API first.\n" + echoed;
  assert.equal(questionIntro(instruction, questions), instruction);
});

test("Git filters obey both the path count and encoded size limits", async () => {
  const { editBatches } = await vite.ssrLoadModule("/src/lib/changes.ts");
  const files = Array.from({ length: 2100 }, (_, i) => "note-" + i);
  assert.deepEqual([...editBatches(files)].map((paths) => paths.length), [2000, 100]);
  const long = Array.from({ length: 650 }, (_, i) => '文"'.repeat(800) + i);
  const batches = [...editBatches(long)];
  assert(batches.length > 2);
  assert.deepEqual(batches.flat(), long);
  for (const paths of batches) assert(Buffer.byteLength(JSON.stringify(paths)) <= 128 << 10);
});

test("Git filters wait for pending native writes before registering a request", async (t) => {
  const writing = Promise.withResolvers();
  let queued = false;
  const { sent, link, target } = await fixture(t, 0, () => queued ? writing.promise : undefined);
  preloadRecent(() => target);
  const { query } = await vite.ssrLoadModule("/src/state/sessions.ts");
  queued = true;
  const filter = query("a", { kind: "outside_git", paths: ["notes.md"] }, "outside_git");
  const request = () => sent.find((m) => m.query?.kind === "outside_git");
  await tick();
  assert.equal(request(), undefined);
  queued = false;
  writing.resolve();
  await tick();
  link.onMessage({ type: "response", request_id: request().request_id,
    reply: { kind: "outside_git", paths: ["notes.md"] } });
  assert.deepEqual((await filter).paths, ["notes.md"]);
});

test("deferred patches share the two download slots across a long edit history", async (t) => {
  const { sent, link, target } = await fixture(t);
  preloadRecent(() => target);
  const { query } = await vite.ssrLoadModule("/src/state/sessions.ts");
  const reads = Array.from({ length: 80 }, (_, ord) =>
    query("a", { kind: "patch", id: "row" + ord, seq: ord + 1, ord, patch: 0 }, "patch"));
  const file = query("a", { kind: "read_file", path: "notes.md" }, "file");
  for (let i = 0; i < reads.length; i++) {
    await tick();
    if (i === 1) {
      const next = sent.find((m) => m.query?.kind === "read_file");
      assert.ok(next);
      link.onMessage({ type: "response", request_id: next.request_id, reply: { kind: "file", data: "" } });
      await file;
      await tick();
    }
    const patches = sent.filter((m) => m.query?.kind === "patch");
    assert.equal(patches.length, Math.min(i + 2, reads.length));
    assert.equal(patches[i].query.ord, i);
    link.onMessage({ type: "response", request_id: patches[i].request_id, reply: { kind: "patch", patch: "+ok" } });
  }
  await Promise.all(reads);
});

test("resuming a long edit list stays bounded and does not include older turns", async (t) => {
  const { sent, link, target, receive } = await fixture(t, 100);
  preloadRecent(() => target);
  const { related } = await vite.ssrLoadModule("/src/state/related.ts");
  const { reading } = await vite.ssrLoadModule("/src/state/reading.ts");
  const saved = reading("a");
  saved.anchor = { id: "start", file: "notes.md", offset: 0 };
  saved.edits = { turn: "start", first: 5 };
  t.after(() => { saved.anchor = saved.edits = undefined; });
  const [clipped, show] = createSignal(true);
  const edits = createRoot((dispose) => {
    t.after(dispose);
    return related("a", "edits", clipped);
  });
  flush();
  for (let seq = 102; seq < 110; seq++) {
    receive({ type: "append", item_id: "child", seq, text: "." });
    t.mock.timers.tick(120);
  }
  const queries = () => sent.filter((m) => m.query?.section === "edits");
  const answer = async (ord, turn) => {
    await tick();
    const request = queries().at(-1);
    assert.equal(request?.query.before, ord + 1);
    const items = [{ id: "row" + ord, ord, seq: ord + 1,
      body: { kind: "tool", tool: "edit", status: "done", label: "", diffs: [{ path: "notes.md", patch: "+text" }] } }];
    link.onMessage({ type: "response", request_id: request.request_id,
      reply: { kind: "related", turn, items, more: true, indexing: false } });
    await tick();
    flush();
  };
  for (let ord = 99; ord >= 77; ord--) await answer(ord, "start");
  assert.equal(queries().length, 23);
  assert.equal(edits.items()[0].ord, 77);
  assert(edits.more());
  for (const visible of [false, true, false, true]) {
    show(visible);
    flush();
    t.mock.timers.tick(360);
    await tick();
  }
  assert.equal(queries().length, 23);
  assert.equal(saved.edits.first, 5);
  edits.retry();
  flush();
  t.mock.timers.tick(0);
  await answer(76, "older");
  assert(edits.failed());
  assert.equal(edits.items()[0].ord, 77);
  const previous = edits.items();
  for (let seq = 110; seq < 118; seq++) {
    receive({ type: "append", item_id: "child", seq, text: "." });
    t.mock.timers.tick(120);
    assert.equal(edits.items(), previous);
    assert.equal(edits.turn(), "start");
    assert(edits.more());
    assert(!edits.stale());
  }
  receive({ type: "upsert", items: [{ id: "edit", seq: 118, ord: 70,
    body: { kind: "tool", tool: "edit", status: "done", label: "", diffs: [] } }] });
  assert.equal(edits.more(), false);
  assert(edits.stale());
  assert.equal(edits.items(), previous);
  t.mock.timers.tick(360);
  await tick();
  assert.equal(queries().at(-1).query.before, 100);
  link.onMessage({ type: "response", request_id: queries().at(-1).request_id,
    reply: { kind: "related", turn: "start", items: [], more: false, indexing: false } });
  await tick();
  flush();
  assert.deepEqual(edits.items(), []);
  assert(!edits.stale());
});

async function pageFixture(t) {
  const { createPage } = await vite.ssrLoadModule("/src/views/page.ts");
  const page = createRoot((dispose) => {
    t.after(dispose);
    return createPage("a", () => {});
  });
  flush();
  let resize;
  const frames = new Set();
  const mocks = {
    ResizeObserver: class {
      constructor(callback) { resize = callback; }
      observe() {}
      disconnect() {}
    },
    CSS: { escape: String },
    requestAnimationFrame(callback) { frames.add(callback); return callback; },
    cancelAnimationFrame(callback) { frames.delete(callback); },
  };
  for (const [key, value] of Object.entries(mocks)) {
    const saved = Object.getOwnPropertyDescriptor(globalThis, key);
    t.after(() => saved ? Object.defineProperty(globalThis, key, saved) : delete globalThis[key]);
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  document.documentElement = { hasAttribute: () => false };
  t.after(() => { delete document.documentElement; });
  return { page, resize: () => resize(), frame() {
    const callbacks = [...frames];
    frames.clear();
    for (const callback of callbacks) callback();
    flush();
  } };
}

async function detachedPage(t) {
  const { link, sent, target, receive } = await fixture(t, 100);
  preloadRecent(() => target);
  const { page, resize, frame } = await pageFixture(t);
  const list = Object.assign(new EventTarget(), {
    isConnected: true, clientHeight: 500, scrollHeight: 600, scrollTop: 0,
    getBoundingClientRect: () => ({ top: 0 }),
    querySelectorAll: () => [],
    querySelector: () => ({ getBoundingClientRect: () => ({ top: 112 }) }),
    scrollTo({ top }) { this.scrollTop = top; },
  });
  const stop = page.watch(list);
  const answer = async (cursor, items) => {
    await tick();
    const request = sent.findLast((m) => m.query?.kind === "history");
    assert.deepEqual(request.query.cursor, cursor);
    link.onMessage({ type: "response", request_id: request.request_id,
      reply: { kind: "history", items, len: 101, through: 101 } });
    await tick();
    flush();
  };
  const seeking = page.seek("q51");
  await answer({ around: "q51" }, [50, 51].map((ord) => ({
    ord, seq: ord + 1, id: "q" + ord, body: { kind: "user", text: "question", attachments: [] },
  })));
  assert(await seeking);
  resize();
  frame();
  return { page, frame, list, answer, link, receive, stop() { page.toEnd(); stop(); } };
}

for (const travel of [false, true]) {
  test("history continues after " + (travel ? "a smooth turn jump" : "an earlier page fails"), async (t) => {
    const { page, list, frame, answer, stop } = await detachedPage(t);
    try {
      if (travel) {
        await page.toTurn(51);
        frame();
        assert.equal(list.scrollTop, 100);
        assert.equal(page.pending(), undefined);
        list.dispatchEvent(new Event("scrollend"));
      } else {
        const loading = page.more("up", true);
        await answer({ before: 50 }, []);
        await loading;
        assert.equal(page.blocked(), "up");
        frame();
        list.scrollTop = 100;
        page.onScroll();
      }
      frame();
      await answer({ from: 52 }, []);
      assert.equal(page.blocked(), "down");
      frame();
      assert.equal(page.pending(), undefined);
    } finally {
      stop();
    }
  });
}

test("an unchanged reconnect resumes reading at the bottom of a detached page", async (t) => {
  const { page, list, frame, answer, link, receive, stop } = await detachedPage(t);
  try {
    link.onStatus("connecting");
    flush();
    link.onStatus("online");
    await tick();
    flush();
    frame();
    list.scrollTop = 100;
    page.onScroll();
    flush();
    frame();
    assert.equal(page.pending(), undefined);
    receive({ type: "opened", window: { start: 100, through: 101, unchanged: 101 }, len: 101, items: [] });
    frame();
    await answer({ from: 52 }, [{ id: "q52", ord: 52, seq: 53,
      body: { kind: "user", text: "continued", attachments: [] } }]);
    assert.equal(page.position("q52"), 52);
  } finally {
    stop();
  }
});

test("scrolling after a failed jump keeps the target available for retry", async (t) => {
  const { page, list, frame, answer, stop } = await detachedPage(t);
  try {
    const jump = page.toTurn(12);
    await answer({ from: 12 }, []);
    await jump;
    list.scrollTop = 100;
    page.onScroll();
    flush();
    frame();
    assert.equal(page.blocked(), "seek");
    assert.equal(page.pending(), undefined);
    page.retry();
    flush();
    assert.equal(page.pending(), "seek");
    await answer({ from: 12 }, []);
  } finally {
    stop();
  }
});

test("automatic paging through empty completions keeps the visible prompt in memory", async (t) => {
  const { page, list, frame, answer, stop } = await detachedPage(t);
  const hidden = (ord) => ({ ord, seq: ord + 1, id: "hidden" + ord, body: { kind: "agent", done: true, text: "" } });
  try {
    list.querySelectorAll = () => [{ dataset: { id: "q50" },
      getBoundingClientRect: () => ({ top: 0, bottom: 200, height: 200 }) }];
    list.querySelector = () => list.querySelectorAll()[0];
    list.scrollTop = 100;
    page.onScroll();
    for (let ord = 52; ord <= 59; ord++) {
      await answer({ from: ord }, [hidden(ord)]);
      frame();
    }
    assert.equal(page.position("q50"), 50);
    assert.equal(page.pending(), undefined);
    assert(page.manual("down"));
    const next = page.more("down", true);
    await answer({ from: 59 }, [hidden(59)]);
    await next;
    assert.equal(page.position("hidden59"), 59);
  } finally {
    stop();
  }
});

test("scrolling holds the visible row and returning to the end never rewinds a long reply", async (t) => {
  const { receive } = await fixture(t);
  receive({ type: "attention", state: "running", usage: {}, turn: "turn", run_id: "run" });
  const rows = Array.from({ length: 29 }, (_, i) => ({
    id: "m" + i, ord: i + 1, seq: i + 2, body: i % 2
      ? { kind: "user", text: "question", attachments: [] }
      : { kind: "agent", text: "answer", done: true },
  }));
  receive({ type: "upsert", items: rows });
  const { page, resize } = await pageFixture(t);
  const first = page.shown()[0].ord;
  let top = 0;
  let growth = 0;
  const elements = () => page.shown().map(({ id }, i) => ({
    dataset: { id }, offsetHeight: 300,
    getBoundingClientRect: () => ({ top: 300 * i - top, bottom: 300 * (i + 1) - top, height: 300 }),
  }));
  const list = Object.assign(new EventTarget(), {
    isConnected: true, clientHeight: 500,
    getBoundingClientRect: () => ({ top: 0 }),
    querySelectorAll: elements,
    querySelector: (selector) => elements().find(({ dataset }) => selector === '[data-id="' + dataset.id + '"]'),
  });
  Object.defineProperties(list, {
    scrollHeight: { get: () => 300 * page.shown().length + growth + (page.shown()[0].ord < first ? 600 : 0) },
    scrollTop: { get: () => top, set: (value) => { top = Math.min(value, list.scrollHeight - list.clientHeight); } },
  });
  const stop = page.watch(list);
  try {
    resize();
    list.scrollTop -= 18;
    const row = elements().find((node) => node.getBoundingClientRect().bottom > 0);
    const before = row.getBoundingClientRect().top;
    growth = 50;
    page.onScroll();
    flush();
    resize();
    assert(page.away());
    assert(page.shown()[0].ord < first);
    assert.equal(list.querySelector('[data-id="' + row.dataset.id + '"]').getBoundingClientRect().top, before);

    // A long answer arrives while reading older turns. Reaching the end
    // by scrolling, then reflowing the page, must not restart that answer.
    growth += 1800;
    resize();
    list.scrollTop = list.scrollHeight;
    page.onScroll();
    flush();
    growth += 74;
    resize();
    flush();
    assert.equal(top, list.scrollHeight - list.clientHeight);
    assert(!page.away());

    // A different long answer should still open at its beginning.
    receive({ type: "upsert", items: [
      { id: "question", ord: 30, seq: 31, body: { kind: "user", text: "next", attachments: [] } },
      { id: "next", ord: 31, seq: 32, body: { kind: "agent", text: "new reply", done: true } },
    ] });
    resize();
    flush();
    assert(page.away());
    assert.equal(elements().at(-1).getBoundingClientRect().top, 10);
    page.toEnd();
    growth += 74;
    resize();
    assert.equal(top, list.scrollHeight - list.clientHeight);
  } finally {
    page.toEnd();
    stop();
  }
});
