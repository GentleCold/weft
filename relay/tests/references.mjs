import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "vite";
import { fileURLToPath } from "node:url";

const vite = await createServer({
  root: fileURLToPath(new URL("..", import.meta.url)),
  configFile: false, envDir: false,
  server: { middlewareMode: true, watch: null, hmr: false, ws: false },
  optimizeDeps: { noDiscovery: true },
});
after(() => vite.close());
const { References } = await vite.ssrLoadModule("/src/references.ts");
const { Catalog } = await vite.ssrLoadModule("/src/catalog.ts");

function fixture() {
  const records = new Map();
  const vault = { async write(rows) { for (const [id, row] of rows) row ? records.set(id, row) : records.delete(id); } };
  const routes = new References(() => {});
  const machines = new Map(["a","b"].map(id => [id, { online: true, endpoint: { isolated: false } }]));
  const link = { from: "a", to: "b", scope: "a".repeat(64), collaborate: true,
    source: { id: "x", run_id: "xx", archive_seen: 1 }, target: { id: "y", run_id: "yy", archive_seen: 2 } };
  const add = () => routes.add(vault, "client", [link], machines, rev => rev.archive_seen > 0);
  const activate = () => routes.update(vault, "a", "activate", [link.scope]);
  const view = (id = "a") => routes.routes(id, machines);
  return { routes, machines, records, vault, link, add, activate, view };
}

test("only a committed full selection opens two directions and survives reconnection", async () => {
  const { routes, machines, records, vault, link, add, activate, view } = fixture();
  await add();
  assert.deepEqual(view().active, []);
  await routes.update(vault, "b", "activate", [link.scope]);
  assert.deepEqual(view().active, []);
  await activate();
  await add();
  for (const id of ["a", "b"]) assert.equal(view(id).active.length, 2);
  machines.get("b").online = false;
  assert.deepEqual(view().links, []);
  machines.get("b").online = true;
  const restored = new References(() => {});
  for (const grant of records.values()) restored.load(grant);
  assert.equal(restored.routes("a", machines).active.length, 2);
  assert.ok(restored.allows("b", "a"));
  restored.retire(new Map(), new Set(), new Set(), "client")();
  assert.deepEqual(restored.routes("a", machines).links, []);
});

test("a deep link, old revision, revoked target or expired selection cannot authorize sends", async () => {
  const { routes, machines, link, add, activate, view, vault } = fixture();
  link.source.archive_seen = 0;
  await assert.rejects(add());
  link.source.archive_seen = 1;
  link.collaborate = false;
  await add();
  await activate();
  assert.deepEqual(view().active, []);
  assert.equal(routes.allows("b", "a"), false);
  routes.retire(new Map(), new Set(["y"]), new Set())();
  assert.deepEqual(view().links, []);
  link.collaborate = true;
  routes.load({ issuer: "client", link, expires: 1 });
  await activate();
  await routes.sweep(vault);
  assert.deepEqual(view().links, []);
  machines.get("b").endpoint.isolated = true;
  await assert.rejects(add());
});

test("an isolated origin can send out only, local threads can still collaborate", async () => {
  const { machines, link, add, activate, view } = fixture();
  machines.get("a").endpoint.isolated = true;
  await add();
  await activate();
  assert.deepEqual(view().active, [link.scope]);
  link.to = "a";
  link.scope = "b".repeat(64);
  await add();
  await activate();
  assert.ok(view().active.includes(link.scope));
});

test("a queued selection stays inactive until accepted and cannot be revived after withdrawal", async () => {
  const { routes, machines, vault, link, add, activate, view } = fixture();
  await add();
  await routes.update(vault, "a", "retain", [link.scope]);
  assert.deepEqual(view().active, []);
  assert.equal(routes.deadline(), Infinity);
  await activate();
  assert.equal(view().active.length, 2);
  const delta = routes.routes("a", machines, new Set([link.scope]));
  assert.deepEqual(delta.revoked, []);
  await routes.update(vault, "a", "retire", [link.scope]);
  await activate();
  assert.deepEqual(view().links, []);
  assert.deepEqual(routes.routes("b", machines, new Set([link.scope])).revoked, [link.scope, "r" + link.scope]);
});

function catalog() {
  const { vault, records } = fixture();
  const hub = new Catalog(vault, () => {}, () => {});
  const machine = "a".repeat(32), project = "b".repeat(32), preset = "c".repeat(32), id = "d".repeat(32);
  hub.machines.set(machine, { id: machine, endpoint: {}, clis: ["codex", "claude"], online: true, purged: [] });
  hub.projects.set(project, { id: project, machine_id: machine, cwd: "/example" });
  hub.presets.set(preset, { id: preset, machine_id: machine, cli: "codex", native_auth: true, model: null });
  const parent = { id, project_id: project, preset_id: preset, run_id: id, avatar: 0, worktree: null,
    model: "sample", effort: "medium", cwd: "/example", state: "idle", archived: null };
  hub.sessions.set(id, parent);
  return { vault, records, hub, machine, project, preset, parent };
}

test("registration commits one local parent link with its child, never a partial or stale result", async () => {
  const { vault, hub, machine, project, parent } = catalog();
  const next = { id: "e".repeat(32), project_id: project, source: parent.id, run_id: parent.run_id,
    archive_seen: 0, cwd: "/example/.weft/worktrees/test", worktree: "test", fork: false };
  for (const bad of [{ cwd: "/other" }, { archive_seen: 1 }, { project_id: "f".repeat(32) }]) {
    assert.throws(() => hub.registerThread(machine, { ...next, ...bad }));
  }
  const child = hub.registerThread(machine, next);
  assert.equal(child.model, parent.model);
  const write = vault.write;
  vault.write = async () => { throw Error("unavailable"); };
  await assert.rejects(hub.registerChild(machine, parent, child));
  assert.equal(hub.sessions.has(child.id), false);
  const view = () => hub.references.routes(machine, hub.machines);
  assert.deepEqual(view().links, []);
  vault.write = write;
  await hub.registerChild(machine, parent, child);
  assert.equal(view().active.length, 1);
  assert.throws(() => hub.registerThread(machine, next));
  await hub.commit([{ ...child, archived: "f".repeat(32), archive_revision: 1 }]);
  assert.deepEqual(view().active, []);
});

test("repeated provider binding is idempotent, separate by engine and never rewrites an active account", async () => {
  const { hub, machine, preset, parent, project } = catalog();
  const selection = { type: "use_account", machine_id: machine, cli: "codex", provider_id: "e".repeat(32) };
  const id = await hub.useAccount(selection);
  assert.equal(await hub.useAccount(selection), id);
  assert.notEqual(await hub.useAccount({ ...selection, cli: "claude" }), id);
  assert.equal(await hub.useAccount({ ...selection, provider_id: null }), preset);
  await assert.rejects(hub.update({ type: "save_preset", preset: { ...hub.presets.get(preset),
    provider_id: selection.provider_id, native_auth: false, name: "test" } }));
  assert.equal(hub.sessions.get(parent.id).preset_id, preset);
  const choice = { type: "create_session", preset_id: id, project_id: project, model: "sample",
    worktree: null, effort: "medium" };
  assert.equal(hub.start(choice, "r").session.effort, "medium");
  assert.throws(() => hub.start({ ...choice, effort: "invalid" }, "r"));
});

test("a child on another machine links to the actual parent machine in both directions", async () => {
  const { hub, machine, parent } = catalog();
  const dest = "e".repeat(32), preset = "f".repeat(32), id = "1".repeat(32);
  hub.machines.set(dest, { id: dest, online: true, endpoint: { isolated: false } });
  hub.presets.set(preset, { id: preset, cli: "codex", machine_id: dest });
  const child = { ...parent, id, run_id: id, preset_id: preset };
  await assert.rejects(hub.registerChild(machine, parent, child));
  await hub.registerChild(dest, parent, child);
  for (const device of [machine, dest]) {
    const { links } = hub.references.routes(device, hub.machines);
    assert.deepEqual(links.map(link => [link.from, link.to, link.source.id, link.target.id]),
      [[machine, dest, parent.id, id], [dest, machine, id, parent.id]]);
  }
});
