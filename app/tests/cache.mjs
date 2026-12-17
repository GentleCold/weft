import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createServer } from "vite";

const vite = await createServer({
  configFile: false,
  envDir: false,
  server: { middlewareMode: true, watch: null, hmr: false },
  optimizeDeps: { noDiscovery: true },
});
after(() => vite.close());
globalThis.window = { matchMedia: () => ({ matches: false }) };
const profile = { id: "fixture", relay: "wss://example.org/" + "a".repeat(32), sealed: "opaque" };
const preferences = {
  "weft.pairing": JSON.stringify([profile, { ...profile, id: "other" }]),
  "weft.pictures.fixture": JSON.stringify([{ sessionId: "thread", path: "example.png", label: "pin" }]),
  "weft.outbox.fixture": JSON.stringify([{ key: "pending", text: "unsent" }]),
};
Object.defineProperty(globalThis, "localStorage", {
  value: Object.freeze({ getItem: (key) => preferences[key] ?? null }),
});

function read(result) {
  const request = { result };
  queueMicrotask(() => request.onsuccess());
  return request;
}

// Drive the real upgrade callback with a separate connection for each starting schema.
async function upgrade(oldVersion, stores) {
  const { cacheUsage } = await vite.ssrLoadModule("/src/lib/cache.ts?from=" + oldVersion);
  const sizesIndex = new Set(oldVersion === 8 ? ["session"] : []);
  const transaction = {
    objectStore(name) {
      assert.ok(Object.hasOwn(stores, name));
      return {
        clear: () => { stores[name] = []; },
        get: (key) => read(stores[name][key]),
        getAll: () => read(stores[name]),
        indexNames: { contains: (key) => sizesIndex.has(key) },
        createIndex: (key) => sizesIndex.add(key),
      };
    },
  };
  const result = {
    objectStoreNames: { contains: (name) => Object.hasOwn(stores, name) },
    createObjectStore(name) {
      assert.ok(!Object.hasOwn(stores, name));
      stores[name] = [];
    },
    deleteObjectStore(name) { delete stores[name]; },
    transaction: () => transaction,
  };
  const request = { result, transaction };
  globalThis.indexedDB = {
    open(name, version) {
      assert.equal(name, "weft.fixture");
      assert.equal(version, 9);
      return request;
    },
  };
  const usage = cacheUsage();
  request.onupgradeneeded({ oldVersion });
  request.onsuccess();
  assert.ok(sizesIndex.has("session"));
  return usage;
}

test("0.1.8 plaintext catalog and messages are gone before the first offline read", async () => {
  const stores = {
    lists: [{ projects: [{ path: "/example" }] }],
    sessions: [{ id: "thread", seq: 1, len: 1 }],
    items: [{ ord: 0, body: { kind: "agent", text: "private reply" } }],
  };
  const usage = await upgrade(1, stores);
  for (const name of ["lists", "sessions", "items"]) assert.deepEqual(stores[name], []);
  assert.deepEqual(usage, { history: 0, assets: 0 });
});

test("0.1.9 retains encrypted data, unsent work, attachments and reviews across the upgrade", async () => {
  const stores = {
    lists: [Uint8Array.of(1)],
    sessions: [{ id: "thread", protocol: 8, bytes: 2 }],
    items: [{ data: Uint8Array.of(2, 3) }],
    outgoing: [{ key: "pending", sealed: "message" }, { key: ["pending", 0], bytes: Uint8Array.of(4) }],
    edits: [{ key: "draft", sealed: "edit" }, Uint8Array.of(5)],
    reviews: [{ header: Uint8Array.of(6) }],
    lifetimes: [{ id: "thread", generation: 1 }],
    assets: [{ header: Uint8Array.of(7), file: Uint8Array.of(8) }],
    sizes: [{ sessions: ["thread"], bytes: 1 }],
  };
  const expected = structuredClone(stores);
  stores.replays = [];
  const usage = await upgrade(8, stores);
  assert.deepEqual(stores, expected);
  assert.deepEqual(usage, { history: 3, assets: 1 });
});
