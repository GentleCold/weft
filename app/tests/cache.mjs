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
};
Object.defineProperty(globalThis, "localStorage", {
  value: Object.freeze({ getItem: (key) => preferences[key] ?? null }),
});

function read(result) {
  const request = { result };
  queueMicrotask(() => request.onsuccess());
  return request;
}

async function openCache(version, stores) {
  const { cacheUsage } = await vite.ssrLoadModule("/src/lib/cache.ts?from=" + version);
  const transaction = {
    abort: () => { request.error = Error("aborted"); },
    objectStore(name) {
      assert.ok(Object.hasOwn(stores, name));
      return {
        get: (key) => read(stores[name][key]),
        getAll: () => read(stores[name]),
      };
    },
  };
  const indexes = [];
  const result = {
    objectStoreNames: { contains: (name) => Object.hasOwn(stores, name) },
    close() {},
    createObjectStore(name, options) {
      assert.ok(!Object.hasOwn(stores, name));
      assert.equal(options?.keyPath, ({ sessions: "id", outgoing: "key", lifetimes: "id" })[name]);
      stores[name] = [];
      return { createIndex: (...args) => indexes.push([name, ...args]) };
    },
    transaction: () => transaction,
  };
  const request = { result, transaction };
  globalThis.indexedDB = {
    open(name, current) {
      assert.equal(name, "weft.fixture");
      assert.equal(current, 9);
      return request;
    },
  };
  const usage = cacheUsage();
  if (version !== 9) request.onupgradeneeded({ oldVersion: version });
  if (request.error) request.onerror();
  else request.onsuccess();
  if (version === 0) assert.deepEqual(indexes, [["sizes", "session", "sessions", { multiEntry: true }]]);
  return usage;
}

test("a fresh profile creates all stores and the download index", async () => {
  const stores = {};
  assert.deepEqual(await openCache(0, stores), { history: 0, assets: 0 });
  assert.deepEqual(Object.keys(stores).sort(),
    ["assets", "edits", "items", "lifetimes", "lists", "outgoing", "reviews", "sessions", "sizes"]);
});

test("an unknown schema is never rewritten", async () => {
  const stores = { other: [1] };
  await assert.rejects(openCache(2, stores), /aborted/);
  await assert.rejects(openCache(9, stores), /incomplete cache/);
  assert.deepEqual(stores, { other: [1] });
});

test("reopening retains encrypted data, unsent work, attachments and reviews", async () => {
  const stores = {
    lists: [Uint8Array.of(1), Uint8Array.of(2, 3)],
    sessions: [{ id: "thread", protocol: 9, bytes: 2 }],
    items: [{ data: Uint8Array.of(2, 3) }],
    outgoing: [{ key: "pending", sealed: "message" }, { key: ["pending", 0], bytes: Uint8Array.of(4) }],
    edits: [{ key: "draft", sealed: "edit" }, Uint8Array.of(5)],
    reviews: [{ header: Uint8Array.of(6) }],
    lifetimes: [{ id: "thread", generation: 1 }],
    assets: [{ header: Uint8Array.of(7), file: Uint8Array.of(8) }],
    sizes: [{ sessions: ["thread"], bytes: 1 }],
  };
  const expected = structuredClone(stores);
  const usage = await openCache(9, stores);
  assert.deepEqual(stores, expected);
  assert.deepEqual(usage, { history: 5, assets: 1 });
});

test("startup shares one device key read, including denial, without caching it for writes", async () => {
  const { deviceReader, seal } = await vite.ssrLoadModule("/src/lib/credentials.ts");
  const generate = () => crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  let key = await generate(), reads = 0;
  globalThis.indexedDB = {
    open(name) {
      assert.equal(name, "weft.identity");
      reads++;
      return read({
        close() {},
        transaction() {
          const tx = { objectStore: () => ({ get: () => read(key) }) };
          queueMicrotask(() => queueMicrotask(() => tx.oncomplete()));
          return tx;
        },
      });
    },
  };
  const message = await seal("pair", "ok");
  const restore = deviceReader();
  assert.equal(reads, 1);
  await Promise.all(Array.from({ length: 100 }, async () => assert.equal(await restore("pair", message), "ok")));
  assert.equal(reads, 2);
  await assert.rejects(restore("other", message));
  key = undefined;
  const denied = deviceReader();
  await assert.rejects(denied("pair", message));
  await assert.rejects(denied("pair", message));
  assert.equal(reads, 3);
  key = await generate();
  await assert.rejects(seal("pair", "new"));
  assert.equal(reads, 4);
});
