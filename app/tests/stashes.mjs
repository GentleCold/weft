import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createServer } from "vite";

const vite = await createServer({
  configFile: false, envDir: false,
  server: { middlewareMode: true, watch: null, hmr: false, ws: false },
  optimizeDeps: { noDiscovery: true },
  plugins: [{
    name: "local-edits",
    load(id) {
      if (id.endsWith("/state/pairing.ts")) return "export const profileKey = key => key";
      if (id.endsWith("/lib/cache.ts")) return `
        export const records = new Map();
        export const savedStashes = async id => [...records.values()].filter(r => r.id === id);
        export const editFile = async (key, address) => records.get([key, address].join());
        export async function writeEdit(key, rev, apply) {
          if ((records.get(String(key))?.revision ?? 0) !== rev) return false;
          apply({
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

test("a stash keeps ordered bytes independently of the original upload and other drafts", async () => {
  const { saveStash, listStashes, restoreStash, deleteStash } = await vite.ssrLoadModule("/src/state/stashes.ts");
  const { records } = await vite.ssrLoadModule("/src/lib/cache.ts");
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
});
