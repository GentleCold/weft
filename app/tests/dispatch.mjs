import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";

function fixture(t, module, source) {
  const url = "data:text/javascript," + encodeURIComponent(source);
  const hooks = registerHooks({
    resolve(name, context, next) {
      if (name === "solid-js") return next(name, { ...context, conditions: ["browser", ...context.conditions] });
      if (context.parentURL.endsWith("/state/" + module + ".ts")) return next(url, context);
      return next(name, context);
    },
  });
  t.after(() => hooks.deregister());
  return import(url);
}

test("a visible send waits for the encrypted commit and a failed write never enters delivery", async (t) => {
  const { writes } = await fixture(t, "outbox", `
    export const writes = [];
    export const writeMessage = () => new Promise(resolve => writes.push(resolve));
    export const profileKey = name => name;
    export const seal = async () => "sealed";
    export const messageFile = null, savedMessages = null, uploadId = null, goalAction = null,
      openBytes = null, sealBytes = null;
  `);
  globalThis.BroadcastChannel = undefined;
  const { reserve, outbox, outgoingOf, received, messagePreview } = await import("../src/state/outbox.ts");
  const message = { sessionId: "thread", runId: "run", machineId: "loom", text: "first", attachments: [] };
  const commit = reserve(message);
  const second = reserve({ ...message, text: "second" });
  const write = commit();
  await tick();
  assert.deepEqual(outbox.saving.map((item) => item.text), ["first", "second"]);
  assert.equal(outgoingOf("thread").length, 0);
  writes.shift()(false);
  assert.equal(await write, undefined);
  const next = second();
  await tick();
  assert.deepEqual(outbox.saving.map((item) => item.text), ["second"]);
  writes.shift()(true);
  const saved = await next;
  await tick();
  assert.equal(outbox.saving.length, 0);
  assert.deepEqual(outgoingOf("thread"), [saved]);
  assert.equal(saved.text, "second");
  const seen = new Set([saved.key]);
  const empty = new Set();
  assert.deepEqual(received("thread", "loom", seen, [], empty), [{ key: saved.key, text: "second" }]);
  assert.deepEqual(received("thread", "loom", seen, [], seen), []);
  assert.deepEqual(received("thread", "loom", seen, [], empty, seen), []);
  assert.deepEqual(received("thread", "loom", seen, [saved.key], empty), []);
  assert.deepEqual(received("thread", "another", seen, [], empty), []);
  const marker = "【a.png · 12345】";
  const text = marker + "x".repeat(1_850_000);
  assert.equal(messagePreview({ text, attachments: [{ marker, name: "a.png" }] }), "【a.png】" + "x".repeat(505));
});

test("late history extends a gallery without replacing its active preview", async (t) => {
  const { history, opens } = await fixture(t, "pictures", `
    export const history = Promise.withResolvers();
    export const earlierFiles = () => history.promise;
    export const filesFrom = (id, images, older = []) => ({ files: [...older, { path: "current", image: true }] });
    export const opens = [];
    export const openPreview = value => opens.push(value);
    export const pinnedPreview = null, pinPreview = null, setPinnedPreview = null;
  `);
  const { showPicture } = await import("../src/state/pictures.ts");
  showPicture("thread", { path: "current" });
  const active = opens[0];
  history.resolve([{ path: "earlier", image: true }]);
  await tick();
  assert.deepEqual(opens, [active]);
  assert.equal(active.slides[active.index].path, "current");
  assert.deepEqual(active.expanded().map((file) => file.path), ["earlier", "current"]);
});
