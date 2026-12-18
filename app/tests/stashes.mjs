import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createServer } from "vite";

const vite = await createServer({
  configFile: false, envDir: false,
  server: { middlewareMode: true, watch: null, hmr: false, ws: false },
  optimizeDeps: { noDiscovery: true },
  plugins: [{
    name: "local-edits",
    load(id) {
      if (id.endsWith("/state/hub.ts")) return `
        export const sessionOf = () => ({ run_id: "run" }), targetOf = () => ({ machineId: "owner" });
        export const hub = {};
      `;
      if (id.endsWith("/state/sessions.ts")) return `
        export const content = { daemons: { owner: "online" } };
        export const writes = [];
        export const editStash = async (...args) => writes.push(args);
        export const query = async () => ({ entries: [] });
        export const upload = async () => ({ path: "path" });
        export const messageFits = () => false;
        export const connectMachine = () => {};
      `;
      if (id.endsWith("/state/noteDraft.ts")) return "export const notesSafe = () => true, restoreNote = () => {}";
      if (id.endsWith("/state/answers.ts")) return "export const restoreAnswer = () => {}";
      if (id.endsWith("/state/pairing.ts")) return "export const profileKey = k => k, reserve = async () => () => {}";
      if (id.endsWith("/lib/cache.ts")) return `
        export const records = new Map(), savedEdits = async () => [];
        export const blocked = new Set();
        export const pendingStashThreads = async () => new Set();
        export const savedStashes = async id => [...records.values()].filter(r => r.id === id);
        export const editFile = async (key, address) => records.get([key, address].join());
        export async function writeEdit(key, rev, apply) {
          if (blocked.has(String(key))) throw new Error("disk full");
          if ((records.get(String(key))?.revision ?? 0) !== rev) return false;
          apply({
            getAllKeys: () => ({}),
            put: (value, key) => records.set(String(key), value),
            delete: key => {
              for (const id of records.keys()) if (id === String(key) || id.startsWith(key + ",")) records.delete(id);
            }
          });
          return true;
        }
      `;
    },
  }],
});
after(() => vite.close());

before(async () => {
  globalThis.IDBKeyRange = { bound: ([key]) => key };
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  globalThis.indexedDB = { open() {
    const get = { result: key };
    const tx = { objectStore: () => ({ get: () => {
      queueMicrotask(() => { get.onsuccess(); tx.oncomplete(); });
      return get;
    } }) };
    const request = { result: { transaction: () => tx, close() {} } };
    queueMicrotask(() => request.onsuccess());
    return request;
  }};
});

test("a stash keeps ordered bytes independently of the original upload and other drafts", async () => {
  const { saveStash, listStashes, restoreStash, deleteStash } = await vite.ssrLoadModule("/src/state/stashes.ts");
  const { records } = await vite.ssrLoadModule("/src/lib/cache.ts");
  const first = new File(["first"], "one.png", { type: "image/png" });
  const second = new File(["second"], "two.txt");
  const text = "private text 【two】 mixed 【one】 @{" + "c".repeat(32) + "}";
  const parts = new Map([["【two】", second], ["【one】", first]]);
  await saveStash("thread", "owner", text, parts);
  await saveStash("thread", "owner", "another", new Map());
  assert.equal((await listStashes("other")).length, 0);
  const rows = await listStashes("thread");
  assert.equal(rows.length, 2);
  assert.doesNotMatch(JSON.stringify([...records]), /private text|one.png|two.txt|second/);
  const row = rows.find(s => s.text === text);
  const files = await restoreStash(row, "owner");
  assert.deepEqual([...files.keys()], [...parts.keys()]);
  assert.equal(await files.get("【one】").text(), "first");
  assert.equal(files.get("【one】").type, "image/png");
  assert.equal(await files.get("【two】").text(), "second");
  await assert.rejects(restoreStash(row, "another machine"));
  assert.equal((await listStashes("thread")).length, 2);
  await deleteStash(row);
  assert.equal(records.size, 1);
  await assert.rejects(restoreStash(row, "owner"));
  await assert.rejects(deleteStash(row));
  await deleteStash(rows.find(s => s.text === "another"));
});

test("a stash that exceeds the limit after upload stays private and recoverable on retry", async () => {
  const { saveStash, listStashes, restoreStash, deleteStash } = await vite.ssrLoadModule("/src/state/stashes.ts");
  const { flushStashes, syncStash } = await vite.ssrLoadModule("/src/state/stashSync.ts");
  const { writes } = await vite.ssrLoadModule("/src/state/sessions.ts");
  const files = new Map([["【one】", new File(["first"], "one.txt")]]);
  const row = await saveStash("other", "owner", "【one】", files);
  await syncStash("other", row);
  const [local] = await listStashes("other");
  assert.ok(!local.sync);
  await assert.rejects(syncStash("other", local));
  await saveStash("other", "owner", "normal", new Map());
  await flushStashes("other");
  assert.deepEqual(writes.map(args => args[3].text), ["normal"]);
  assert.equal((await listStashes("other")).length, 1);
  assert.equal(await (await restoreStash(local, "owner")).get("【one】").text(), "first");
  await deleteStash(local);
});

test("a failed replacement that removes a pending file cannot retire the only stash", async () => {
  const { saveEdit, editStored, removeEdit } = await vite.ssrLoadModule("/src/state/edits.ts");
  const { records, blocked } = await vite.ssrLoadModule("/src/lib/cache.ts");
  const gate = Promise.withResolvers();
  const file = new File(["data"], "one.txt");
  const read = file.arrayBuffer.bind(file);
  file.arrayBuffer = () => gate.promise.then(read);
  const draft = { id: "local", owner: "machine", origin: "old", text: "[file]", files: [],
    waiting: [{ marker: "[file]", name: file.name, type: file.type }] };
  await saveEdit(draft, new Map([["[file]", file]]), assert.fail);
  const key = [...records.values()].find(row => row.id === "local").key;
  const stored = editStored("local", "old", ["[file]"]);
  blocked.add(key);
  await assert.rejects(saveEdit({ ...draft, origin: "new", text: "new", waiting: [] }, new Map(), assert.fail));
  gate.resolve();
  assert.equal(await stored, false);
  blocked.delete(key);
  await removeEdit("local");
});
