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
const { Games } = await vite.ssrLoadModule("/src/games.ts");
const { Inbox } = await vite.ssrLoadModule("/src/inbox.ts");
const { random } = await vite.ssrLoadModule("/src/vault.ts");
const { gameScope, sharedProof } = await vite.ssrLoadModule("/@fs/" +
  new URL("../../app/src/lib/sharedEnvelope.ts", import.meta.url).pathname);

function fixture(read) {
  const hub = random(32), store = new Map();
  const vault = {
    read: key => { read?.(key); return structuredClone(store.get(key)); },
    write: rows => rows.forEach((value, key) => value === undefined ? store.delete(key) : store.set(key, value)),
  };
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const sender = publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("hex");
  const guest = generateKeyPairSync("ed25519");
  const other = guest.publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("hex");
  const next = generateKeyPairSync("ed25519");
  const later = next.publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("hex");
  const peer = signing_key => ({ signing_key, public_key: random(32), name: "Example" });
  const clients = [peer(sender), peer(other)];
  const create = (parts = 0, binding = hub, as = sender) => {
    const header = { id: random(), ephemeral: random(32), sender: as, parts, body: "AAAA",
      keys: clients.map(c => [c.public_key, "A".repeat(64)]) };
    const key = as === sender ? privateKey : as === other ? guest.privateKey : next.privateKey;
    const signature = sign(null, Buffer.from(sharedProof(binding, header)), key).toString("hex");
    return { ...header, signature };
  };
  let inbox = new Inbox(vault, hub), changes = 0;
  const run = (type, fields = {}, as = sender) =>
    inbox.handle({ type, request_id: "r1", ...fields }, as, clients, () => changes++);
  const game = (action, as = sender, paper, pass_play) => new Games(vault, hub).handle(
    { type: "game", request_id: "g1", action, paper, pass_play }, as, clients, () => changes++);
  const save = (slot, previous = null, as = sender) => ({
    kind: "save", slot, previous, message: create(0, gameScope(hub, slot, previous), as),
  });
  return { game, save, sender, clients, other, later: peer(later), create, run, store, changes: () => changes,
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

test("a game checkpoint is bound to its sender, audience, game and previous revision, outside the inbox", async () => {
  const { game, save, run, create, clients, other, sender, later, store } = fixture();
  const a = save("boxes");
  assert.ok((await game(a, other)).error);
  assert.ok((await game({ ...a, message: create() })).error);
  assert.ok((await game({ ...a, slot: "rush" })).error);
  assert.ok((await run("post_shared", { message: a.message })).error);
  const first = await game(a);
  assert.equal(first.error, null);
  const get = { kind: "get", slot: "boxes", id: a.message.id, sender };
  assert.equal((await game(get, other)).message.signature, a.message.signature);
  assert.ok((await game(a)).error);
  const b = save("boxes", get.id);
  clients.push(later);
  assert.ok((await game(b)).error);
  assert.equal((await game(get, later.signing_key)).message, null);
  assert.equal((await game(save("boxes", get.id))).error, null);
  assert.ok((await game(get)).error);
  assert.equal((await game(save("rush"))).saves.length, 2);
  assert.equal((await run("list_shared")).messages.length, 0);
  assert.equal(store.size, 3);
  clients.shift();
  assert.ok((await game(get)).error);
  assert.equal((await game({ kind: "list" }, other)).saves.length, 2);
  const replacement = { ...later, public_key: random(32), signing_key: random(32) };
  clients.splice(0, clients.length, replacement);
  assert.deepEqual((await game({ kind: "list" }, replacement.signing_key)).saves, []);
  assert.equal(store.size, 1);
});

test("revoking the last writer preserves the shared base for remaining recipients", async () => {
  const { game, save, sender, clients, other } = fixture();
  const last = save("rush");
  const id = last.message.id;
  await game(last);
  clients.shift();
  assert.ok((await game({ kind: "list" }, sender)).error);
  assert.ok((await game(save("rush", null, other), other)).error);
  const get = { kind: "get", slot: "rush", sender, id };
  assert.deepEqual((await game(get, other)).message, last.message);
  const next = save("rush", id, other);
  assert.equal((await game(next, other)).error, null);
  assert.equal((await game(get, other)).message, null);
});

test("each game has one revision across devices and racing writers cannot replace it", async () => {
  const { game, save, sender, clients, other, later, store } = fixture();
  const first = save("boxes");
  assert.equal((await game(first)).error, null);
  const id = first.message.id;
  const stale = save("boxes", id);
  assert.ok((await game(save("boxes", null, other), other)).error);
  const next = save("boxes", id, other);
  assert.equal((await game(next, other)).error, null);
  assert.ok((await game(stale)).error);
  assert.ok((await game({ kind: "get", slot: "boxes", sender, id })).error);
  assert.equal(store.size, 2);
  const current = (await game({ kind: "list" })).saves;
  assert.deepEqual(current.map(s => s.id), [next.message.id]);
  assert.equal((await game({ ...current[0], kind: "get" })).message.signature, next.message.signature);
  clients.push(later);
  const pending = await game({ kind: "list" }, later.signing_key);
  assert.deepEqual(pending.saves, []);
  assert.deepEqual(pending.waiting, ["boxes"]);
  assert.ok((await game(save("boxes", null, later.signing_key), later.signing_key)).error);
  assert.equal((await game(save("boxes", next.message.id))).error, null);
  const included = await game({ kind: "list" }, later.signing_key);
  assert.equal(included.saves.length, 1);
  assert.deepEqual(included.waiting, []);
});

test("a writer can recover its own acknowledgement after several later moves", async () => {
  const { game, save, clients, sender, other, store } = fixture();
  const first = save("boxes");
  await game(first);
  const second = save("boxes", first.message.id, other);
  await game(second, other);
  const third = save("boxes", second.message.id, other);
  await game(third, other);
  const mine = (await game({ kind: "list" })).saves[0];
  assert.equal(mine.accepted, first.message.id);
  assert.equal(mine.id, third.message.id);
  assert.equal(mine.receipts, undefined);
  assert.equal((await game({ kind: "list" }, other)).saves[0].accepted, third.message.id);
  clients.shift();
  await game(save("boxes", third.message.id, other), other);
  assert.equal(store.get("games-index").saves[0].receipts[sender], undefined);
});

test("reading an older multi-device index exposes only the last save and leaves copies untouched", async () => {
  const { game, save, store, other } = fixture();
  const old = save("boxes");
  await game(old);
  const before = structuredClone(store.get("games-index").saves[0]);
  const next = save("boxes", before.id, other);
  await game(next, other);
  store.set("games-" + before.sender + "-boxes", old.message);
  store.get("games-index").saves.unshift(before);
  const snapshot = structuredClone(store);
  const latest = (await game({ kind: "list" })).saves;
  assert.deepEqual(latest.map(s => s.id), [next.message.id]);
  assert.deepEqual(store, snapshot);
  assert.ok((await game(save("boxes", before.id))).error);
  assert.deepEqual(store, snapshot);
  assert.equal((await game(save("boxes", next.message.id))).error, null);
  assert.equal(store.size, 2);
});

test("a missing body retains the visible revision for an explicit conditional repair", async () => {
  const { game, save, store, sender, other } = fixture();
  const initial = save("boxes");
  const id = initial.message.id;
  await game(initial);
  store.delete("games-" + sender + "-boxes");
  const missing = await game({ kind: "get", slot: "boxes", sender, id }, other);
  assert.ok(missing.error);
  assert.equal(missing.message, null);
  assert.equal(missing.saves[0].id, id);
  assert.equal((await game(save("boxes", id, other), other)).error, null);
  assert.ok((await game(save("boxes", id))).error);
});

test("only an unreadable body can request repair during a failed vault read", async () => {
  let fault;
  const { game, save, sender, other } = fixture(key => {
    if (fault && key !== "games-index") throw fault;
  });
  const initial = save("boxes");
  await game(initial);
  const id = initial.message.id;
  const get = { kind: "get", slot: "boxes", sender, id };
  for (fault of [new DOMException("Damaged", "OperationError"), new SyntaxError()]) {
    const reply = await game(get, other);
    assert.ok(reply.error);
    assert.equal(reply.message, null);
    assert.equal(reply.saves[0].id, id);
  }
  fault = new Error("Unavailable");
  await assert.rejects(game(get, other), fault);
});

test("the persisted table admits two seats and only commits a fresh legal move on the correct turn", async () => {
  const { game, clients, sender, other, later } = fixture();
  clients.push(later);
  const open = { kind: "create", cols: 2, rows: 1, first: 2 };
  for (const bad of [{ cols: 13 }, { rows: -1 }, { first: "2" }]) assert.ok((await game({ ...open, ...bad })).error);
  const { table } = await game(open);
  const join = { kind: "join", revision: table.revision };
  assert.ok((await game(open)).error);
  assert.ok((await game(join)).error);
  assert.ok((await game({ ...join, kind: "move", edge: 0 }, other)).error);
  let current = (await game(join, other)).table;
  assert.ok((await game({ ...join, revision: current.revision }, later.signing_key)).error);
  assert.ok((await game({ kind: "leave", revision: current.revision }, later.signing_key)).error);
  const order = [0, 1, 2, 4, 5, 6, 3];
  for (const [i, edge] of order.entries()) {
    const actor = i % 2 ? sender : other;
    const move = { kind: "move", edge, revision: current.revision };
    assert.ok((await game(move, i % 2 ? other : sender)).error);
    assert.ok((await game({ ...move, edge: i ? 0 : -1 }, actor)).error);
    const result = await game(move, actor);
    assert.equal(result.error, null);
    current = result.table;
    assert.deepEqual(current.moves, order.slice(0, i + 1));
    assert.ok((await game(move, actor)).error);
  }
  assert.equal((await game({ kind: "leave", revision: current.revision }, other)).table, null);
});

test("captures keep the turn, and expired or revoked seats free the table", async () => {
  const { game, clients, sender, other, store } = fixture();
  const create = { kind: "create", cols: 2, rows: 2, first: 1 };
  const { revision } = (await game(create)).table;
  let table = (await game({ kind: "join", revision }, other)).table;
  for (const [edge, actor] of [[0, sender], [2, other], [3, sender], [5, other], [6, other]]) {
    const result = await game({ kind: "move", revision: table.revision, edge }, actor);
    assert.equal(result.error, null);
    table = result.table;
  }
  clients.pop();
  assert.equal((await game({ kind: "list" })).table, null);
  assert.equal((await game(create)).error, null);
  store.get("games-index").expires = Date.now() - 1;
  assert.equal((await game({ kind: "list" })).table, null);
});

test("paper checkpoints require opt-in and old clients retain the original pair of games", async () => {
  const { game, save, sender, other, clients, later } = fixture();
  const soccer = save("soccer");
  assert.ok((await game(soccer)).error);
  assert.ok((await game({ ...soccer, slot: "sprouts" }, sender, true)).error);
  assert.equal((await game(soccer, sender, true)).error, null);
  const id = soccer.message.id;
  const get = { kind: "get", id, sender, slot: "soccer" };
  assert.equal((await game(get, other)).message, null);
  assert.deepEqual((await game(get, other, true)).message, soccer.message);
  assert.equal((await game(save("sprouts"), sender, true)).saves.length, 2);
  assert.deepEqual((await game(save("boxes"))).saves.map(s => s.slot), ["boxes"]);
  assert.equal((await game(save("rush"))).saves.length, 2);
  assert.equal((await game({ kind: "list" }, other, true)).saves.length, 4);
  clients.push(later);
  assert.deepEqual((await game({ kind: "list" }, later.signing_key)).waiting, ["boxes", "rush"]);
  assert.ok((await game(save("soccer", id, later.signing_key), later.signing_key, true)).error);
});

test("older clients cannot mistake pass-and-play saves for damaged checkpoints", async () => {
  for (const slot of ["soccer", "sprouts"]) {
    const { game, save, sender, other } = fixture();
    const current = (action, as = sender) => game(action, as, undefined, true);
    const old = action => game(action, other, true);
    const original = save(slot, null, other);
    assert.equal((await old(original)).error, null);
    const get = { kind: "get", slot, sender: other, id: original.message.id };
    assert.deepEqual((await current(get)).message, original.message);
    const next = save(slot, get.id);
    assert.equal((await current(next)).error, null);
    const latest = { ...get, sender, id: next.message.id };
    const list = await old({ kind: "list" });
    assert.deepEqual(list.saves, []);
    assert.deepEqual(list.waiting, [slot]);
    assert.equal((await old(latest)).message, null);
    assert.ok((await old(save(slot, latest.id, other))).error);
    assert.deepEqual((await current(latest, other)).message, next.message);
    assert.equal((await current(save(slot, latest.id, other), other)).error, null);
    assert.equal((await current(save("boxes"))).error, null);
    assert.deepEqual((await old({ kind: "list" })).saves.map(s => s.slot), ["boxes"]);
  }
});

test("Soccer and Sprouts have separate seats, legal paths, revisions and lifetimes", async () => {
  const { game, clients, sender, other, later, store } = fixture();
  const paper = (action, who) => game(action, who, true);
  clients.push(later);
  const create = { kind: "open_paper", slot: "soccer", seeds: 0 };
  assert.ok((await game(create)).error);
  for (const bad of [{ seeds: 1 }, { seeds: undefined }, { slot: "boxes" }, { slot: "sprouts", seeds: 9 }]) {
    assert.ok((await paper({ ...create, ...bad })).error);
  }
  const { revision } = (await paper(create)).paper[0];
  assert.ok((await paper(create)).error);
  assert.ok((await game({ kind: "join", revision }, other)).error);
  assert.equal((await game({ kind: "list" })).paper, undefined);
  const sprout = (await paper({ ...create, slot: "sprouts", seeds: 2 })).paper[1];
  assert.equal((await game({ kind: "create", cols: 3, rows: 3, first: 1 })).error, null);
  assert.ok((await paper({ kind: "draw", revision, path: [49] })).error);
  const current = (await paper({ kind: "join", revision }, other)).paper[0];
  assert.ok((await paper({ kind: "draw", revision, path: [49] })).error);
  const draw = { kind: "draw", revision: current.revision };
  for (const path of [null, [], [49, 50], [60], ["49"], [-1]]) assert.ok((await paper({ ...draw, path })).error);
  assert.ok((await paper({ ...draw, path: [49] }, other)).error);
  let table = current;
  for (const [actor, dest] of [[sender, 49], [other, 50], [sender, 58], [sender, 48]]) {
    const move = { kind: "draw", revision: table.revision, path: [dest] };
    assert.ok((await paper(move, later.signing_key)).error);
    const reply = await paper(move, actor);
    assert.equal(reply.error, null);
    assert.ok((await paper(move, actor)).error);
    table = reply.paper[0];
  }
  const joined = (await paper({ kind: "join", revision: sprout.revision }, other)).paper[1];
  const line = { kind: "draw", revision: joined.revision };
  const a = 36 * 65 + 18;
  assert.ok((await paper({ ...line, path: [1, a, a + 1, a] })).error);
  assert.ok((await paper({ ...line, path: [1, a, a + 66, a + 1, a + 65, a] })).error);
  const path = [14, ...Array.from({ length: 29 }, (_, i) => a + i)];
  const result = await paper({ ...line, path });
  assert.equal(result.error, null);
  assert.deepEqual(result.paper[1].moves, [path]);
  assert.ok((await paper({ ...line, revision: result.paper[1].revision, path }, other)).error);
  assert.ok((await paper({ kind: "leave", revision: table.revision }, later.signing_key)).error);
  store.get("games-index").paper[0].expires = Date.now() - 1;
  assert.deepEqual((await paper({ kind: "list" })).paper.map(r => r.slot), ["sprouts"]);
  clients.splice(1, 1);
  const last = await paper({ kind: "list" });
  assert.deepEqual(last.paper, []);
  assert(last.table);
});
