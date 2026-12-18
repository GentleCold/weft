import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createServer } from "vite";
import { generateKeyPairSync, sign } from "node:crypto";

const vite = await createServer({
  configFile: false, envDir: false,
  server: { middlewareMode: true, watch: null, hmr: false, ws: false },
  optimizeDeps: { noDiscovery: true },
});
after(() => vite.close());
const { Inbox } = await vite.ssrLoadModule("/src/inbox.ts");
const { random } = await vite.ssrLoadModule("/src/vault.ts");
const { sharedProof } = await vite.ssrLoadModule("/@fs/" +
  new URL("../../app/src/lib/sharedEnvelope.ts", import.meta.url).pathname);

function fixture() {
  const hub = random(32), store = new Map();
  const vault = {
    read: key => structuredClone(store.get(key)),
    write: rows => rows.forEach((value, key) => value === undefined ? store.delete(key) : store.set(key, value)),
  };
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const sender = publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("hex");
  const other = random(32), later = random(32);
  const peer = signing_key => ({ signing_key, public_key: random(32), name: "Example" });
  const clients = [peer(sender), peer(other)];
  const create = (parts = 0) => {
    const header = { id: random(), ephemeral: random(32), sender, parts, body: "AAAA",
      keys: clients.map(c => [c.public_key, "A".repeat(64)]) };
    const signature = sign(null, Buffer.from(sharedProof(hub, header)), privateKey).toString("hex");
    return { ...header, signature };
  };
  let inbox = new Inbox(vault, hub), changes = 0;
  const run = (type, fields = {}, as = sender) =>
    inbox.handle({ type, request_id: "r1", ...fields }, as, clients, () => changes++);
  return { clients, other, later: peer(later), create, run, store, changes: () => changes,
    restart: () => { inbox = new Inbox(vault, hub); } };
}

test("only the writer can finish, a partial upload stays hidden and client removal blocks publication", async () => {
  const { create, run, clients, other, changes, restart } = fixture();
  const message = create(2);
  const part = { id: message.id, part: 0, data: "BBBB" };
  assert.ok((await run("post_shared", { message: { ...message, body: "CCCC" } })).error);
  assert.ok((await run("post_shared", { message }, other)).error);
  assert.equal((await run("post_shared", { message })).error, null);
  assert.ok((await run("upload_shared", part, other)).error);
  assert.equal((await run("upload_shared", part)).error, null);
  restart();
  assert.equal((await run("read_shared", part, other)).data, null);
  assert.deepEqual((await run("list_shared")).messages, []);
  clients.pop();
  assert.ok((await run("upload_shared", { ...part, part: 1 })).error);
  assert.ok((await run("post_shared", { message })).error);
  assert.equal(changes(), 0);
});

test("publication is atomic and limited to original, still paired clients", async () => {
  const { create, clients, later, run, other, changes, store, restart } = fixture();
  const message = create(1);
  const part = { id: message.id, part: 0, data: "BBBB" };
  await run("post_shared", { message });
  await run("upload_shared", part);
  assert.equal(changes(), 1);
  restart();
  clients.push(later);
  assert.equal((await run("list_shared", {}, other)).messages.length, 1);
  assert.equal((await run("read_shared", part, other)).data, "BBBB");
  assert.deepEqual((await run("list_shared", {}, later.signing_key)).messages, []);
  assert.equal((await run("read_shared", part, later.signing_key)).data, null);
  assert.ok((await run("delete_shared", part, later.signing_key)).error);
  clients.splice(1, 1);
  assert.ok((await run("list_shared", {}, other)).error);
  assert.equal((await run("delete_shared", part)).error, null);
  assert.equal(changes(), 2);
  assert.deepEqual([...store.keys()], ["inbox-list"]);
  assert.deepEqual((await run("list_shared")).messages, []);
});
