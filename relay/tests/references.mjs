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

test("activating a read-only archive mention never grants deletion, including after reconnect", async () => {
  const { routes, machines, records, vault, link, add } = fixture();
  link.collaborate = false;
  await add();
  await routes.update(vault, "a", "retain", [link.scope]);
  const restored = new References(() => {});
  restored.load(records.get(link.scope));
  const view = id => restored.routes(id, machines);
  assert.deepEqual(view("a").purge, []);
  await restored.update(vault, "a", "activate", [link.scope]);
  assert.equal(records.get(link.scope).active, undefined);
  assert.deepEqual(view("a").links, [link]);
  assert.deepEqual(view("a").purge, []);
  assert.equal(restored.deletion(link.scope, "a", link.source, link.target), undefined);
  assert.deepEqual(view("b").purge, []);
  assert.deepEqual(view("a").active, []);
  await restored.update(vault, "a", "retire", [link.scope]);
  assert.deepEqual(view("a").purge, []);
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

function catalog(emit = () => {}) {
  const { vault, records } = fixture();
  const hub = new Catalog(vault, emit, () => {});
  const machine = "a".repeat(32), project = "b".repeat(32), preset = "c".repeat(32), id = "d".repeat(32);
  hub.machines.set(machine, { id: machine, endpoint: {}, clis: ["codex", "claude"], online: true, purged: [] });
  hub.projects.set(project, { id: project, machine_id: machine, cwd: "/example", name: "Example" });
  hub.presets.set(preset, { id: preset, machine_id: machine, cli: "codex" });
  const parent = { id, project_id: project, preset_id: preset, run_id: id, avatar: 0, worktree: null,
    model: "sample", effort: "medium", cwd: "/example", state: "idle", archived: null };
  hub.sessions.set(id, parent);
  return { vault, records, hub, machine, project, preset, parent };
}

test("sidebar orders persist only for complete lists and pin changes commit with their positions", async () => {
  const events = [];
  const { hub, machine, project, parent, vault, records } = catalog(m => events.push(m));
  vault.put = (key, value) => vault.write(new Map([[key, value]]));
  const peer = "1".repeat(32), other = "2".repeat(32), preset = "3".repeat(32);
  const second = "4".repeat(32), foreign = "5".repeat(32);
  hub.machines.set(peer, { id: peer, project_order: [] });
  hub.projects.set(other, { id: other, machine_id: machine });
  hub.presets.set(preset, { id: preset, machine_id: peer });
  hub.sessions.set(second, { ...parent, id: second, project_id: other });
  hub.sessions.set(foreign, { ...parent, id: foreign, preset_id: preset, pinned: true });
  const pin = (id, pinned) => hub.update({ type: "pin_session", id, run_id: parent.run_id, archive_seen: 0, pinned });
  const order = (type, ...ids) => hub.update({ type, machine_id: machine, ids });
  const pins = (...ids) => order("order_pins", ...ids);
  await order("order_machines", peer, machine);
  assert.deepEqual(records.get("machine_order"), [peer, machine]);
  assert.deepEqual(events.pop().ids, [peer, machine]);
  await assert.rejects(order("order_machines", peer, peer));
  await order("order_projects", other, project);
  assert.deepEqual(events.pop().machine.project_order, [other, project]);
  await assert.rejects(order("order_projects", project));
  await pin(parent.id, true);
  await pin(second, true);
  assert.deepEqual(records.get(machine).pin_order, [second, parent.id]);
  await pins(parent.id, second);
  await pin(second, true);
  for (const ids of [[second], [second, second], [foreign, second], [project, second]]) {
    await assert.rejects(pins(...ids));
  }
  await hub.register(machine, "public", { machine_id: machine, room: machine, clis: ["codex"],
    name: "Workshop", os: "linux", version: "test" });
  assert.deepEqual(records.get(machine).pin_order, [parent.id, second]);
  assert.deepEqual(records.get(machine).project_order, [other, project]);
  const write = vault.write;
  vault.write = async () => { throw Error("unavailable"); };
  await assert.rejects(pin(second, false));
  assert.equal(hub.sessions.get(second).pinned, true);
  assert.deepEqual(hub.machines.get(machine).pin_order, [parent.id, second]);
  vault.write = write;
  await hub.update({ type: "archive_session", id: parent.id, run_id: parent.run_id, archive_seen: 0, restore: null });
  assert.deepEqual(records.get(machine).pin_order, [second]);
  await assert.rejects(pins(parent.id, second));
  await pin(second, false);
  assert.deepEqual(records.get(machine).pin_order, []);
});

test("global pin reorders validate membership, persist atomically and survive older clients", async () => {
  const events = [];
  const { hub, machine, parent, vault, records } = catalog(message => events.push(message));
  const peer = "1".repeat(32), preset = "2".repeat(32), second = "3".repeat(32), remote = "4".repeat(32);
  const archived = "5".repeat(32);
  hub.machines.set(peer, { id: peer, online: false, project_order: [], purged: [] });
  hub.presets.set(preset, { id: preset, machine_id: peer });
  hub.sessions.set(second, { ...parent, id: second });
  hub.sessions.set(remote, { ...parent, id: remote, preset_id: preset });
  hub.sessions.set(archived, { ...parent, id: archived, archived: "old", pinned: true });
  const pin = (id, pinned) => hub.update({ type: "pin_session", id, run_id: parent.run_id, archive_seen: 0, pinned });
  const reorder = (...ids) => hub.update({ type: "order_all_pins", ids });
  for (const id of [remote, parent.id, second]) await pin(id, true);
  assert.ok(hub.snapshot().features.includes("global_pins"));
  assert.deepEqual(records.get(machine).pin_ranks, [3, 2]);
  assert.deepEqual(records.get(peer).pin_ranks, [1]);
  for (const ids of [[parent.id, second], [parent.id, second, second], [parent.id, second, archived]]) {
    await assert.rejects(reorder(...ids));
  }
  const write = vault.write;
  events.length = 0;
  vault.write = async () => { throw Error("unavailable"); };
  await assert.rejects(reorder(parent.id, remote, second));
  assert.deepEqual(events, []);
  assert.deepEqual(hub.machines.get(machine).pin_order, [second, parent.id]);
  assert.deepEqual(hub.machines.get(peer).pin_ranks, [1]);
  vault.write = async rows => {
    assert.deepEqual(new Set(rows.keys()), new Set([machine, peer]));
    await write(rows);
  };
  await reorder(parent.id, remote, second);
  vault.write = write;
  assert.deepEqual(records.get(machine).pin_order, [parent.id, second]);
  assert.deepEqual(records.get(machine).pin_ranks, [3, 1]);
  assert.deepEqual(records.get(peer).pin_order, [remote]);
  assert.deepEqual(records.get(peer).pin_ranks, [2]);
  assert.equal(events.filter(e => e.type === "machine_changed").length, 2);
  await hub.update({ type: "order_pins", machine_id: machine, ids: [second, parent.id] });
  await hub.register(machine, "public", { machine_id: machine, room: machine, clis: ["codex"],
    name: "Workshop", os: "linux", version: "test" });
  assert.deepEqual(records.get(machine).pin_ranks, [3, 1]);
  await hub.update({ type: "archive_session", id: second, run_id: parent.run_id, archive_seen: 0, restore: null });
  assert.deepEqual(records.get(machine).pin_order, [parent.id]);
  assert.deepEqual(records.get(machine).pin_ranks, [1]);
  await assert.rejects(reorder(parent.id, remote, second));
  await pin(remote, false);
  assert.deepEqual(records.get(peer).pin_ranks, []);
});

test("a rollback can shorten a machine's pin order without updating its global ranks", async () => {
  const { hub, machine, parent, records } = catalog();
  await hub.register(machine, "public", { machine_id: machine, room: machine, clis: ["codex"],
    name: "Workshop", os: "linux", version: "test" });
  await hub.update({ type: "pin_session", id: parent.id, run_id: parent.run_id, archive_seen: 0, pinned: true });
  // The previous Worker spread the machine record and replaced only pin_order on unpin.
  const old = { ...records.get(machine), pin_order: [] };
  assert.deepEqual(old.pin_ranks, [1]);
  const load = async (pin_ranks = old.pin_ranks) => {
    const next = new Catalog({
      async *entries() { yield { ...old, pin_ranks }; },
      async read() {},
      write: () => assert.fail("unexpected write"),
    }, () => {}, () => {});
    await next.load();
    return next.machines.get(machine);
  };
  assert.deepEqual((await load()).pin_ranks, []);
  for (const invalid of ["1", [0], [1, 2], [1, 1], [1.5]]) await assert.rejects(load(invalid));
});

test("full recovery validates and preserves ranked pins, including backups without ranks", async () => {
  const [first, second, other, archived] = ["1", "2", "3", "4"].map(c => c.repeat(32));
  const order = [second, first];
  for (const pin_order of [order, undefined]) {
    const { hub, machine, project, preset, parent, records } = catalog();
    hub.sessions.clear();
    hub.projects.clear();
    hub.presets.clear();
    const sessions = [first, second, other, archived].map(id => ({ ...parent, id, pinned: id !== other,
      created_at: 1, updated_at: 1, archived: id === archived ? "stamp" : null }));
    const space = { machine_id: machine, order: [project], sessions,
      projects: [{ id: project, name: "Sample", cwd: "/example", created_at: 1 }],
      presets: [{ id: preset, cli: "codex", created_at: 1 }] };
    const restore = pins => hub.restore({ type: "restore_space", space: { ...space, pin_order: pins } }, true);
    for (const invalid of [[first], [second, second], [first, other], [first, archived], [first, preset]]) {
      await assert.rejects(restore(invalid));
    }
    await restore(pin_order);
    assert.equal(hub.machines.get(machine).guarded_cleanup, true);
    assert.deepEqual(records.get(machine).pin_order, pin_order ?? []);
    assert.deepEqual(hub.machines.get(machine).pin_order, pin_order ?? []);
  }
});

test("Antigravity overrides survive backup restore but not legacy project or thread copies", async () => {
  for (const mode of ["backup", "project", "thread"]) {
    const { hub, machine, project, parent, preset } = catalog();
    const target = hub.machines.get(machine);
    target.clis.push("agy");
    target.project_order = [];
    hub.sessions.clear();
    hub.presets.get(preset).cli = "agy";
    if (mode !== "thread") hub.projects.clear();
    if (mode === "backup") hub.presets.clear();
    const space = { machine_id: machine, order: [], thread_only: mode === "thread" || undefined,
      projects: [{ id: project, name: "Sample", cwd: "/example", created_at: 1 }],
      presets: [{ ...hub.presets.get(preset), id: preset, cli: "agy", created_at: 1 }],
      sessions: [{ ...parent, effort: "high", forked_from: null, created_at: 1, updated_at: 1 }] };
    const type = mode === "backup" ? "restore_space" : "import_project";
    await hub.restore({ type, source: "1".repeat(32), space }, true);
    assert.equal(hub.sessions.get(parent.id).effort, mode === "backup" ? "high" : null);
  }
});

test("Antigravity effort overrides stay with the thread and can return to the model default", async () => {
  const { hub, machine, parent, preset, project } = catalog();
  hub.machines.get(machine).clis.push("agy");
  hub.presets.get(preset).cli = "agy";
  const tune = effort => hub.update({ type: "tune_session", id: parent.id, run_id: parent.run_id, archive_seen: 0, effort });
  await tune("high");
  assert.equal(hub.sessions.get(parent.id).effort, "high");
  assert.equal(hub.presets.get(preset).last_effort, undefined);
  assert.equal(hub.machines.get(machine).thread_defaults, undefined);
  const next = hub.start({ type: "continue_session", id: parent.id, run_id: parent.run_id, archive_seen: 0,
    preset_id: preset, project_id: project, model: "next" }, "r");
  assert.equal(next.session.effort, null);
  for (const model of [null, "sample"]) {
    const imported = hub.start({ type: "import_session", project_id: project, preset_id: preset,
      cli_session: "conversation", model, effort: "high" }, "r");
    assert.equal(imported.session.effort, model ? "high" : null);
  }
  await assert.rejects(tune("persistent"));
  await tune(null);
  assert.equal(hub.sessions.get(parent.id).effort, null);
});

test("a live machine adds a project once, preserving existing names and other machines", async () => {
  const { hub, machine, project, parent, vault } = catalog();
  const source = { id: parent.id, run_id: parent.run_id, archive_seen: 0 };
  const request = { type: "register_project", source, cwd: "/examples/new", name: "Workshop",
    make_general: true, id: project, machine_id: "b".repeat(32) };
  for (const bad of [{ archive_seen: 1 }, { run_id: "f".repeat(32) }]) {
    await assert.rejects(hub.registerProject(machine, { ...request, source: { ...source, ...bad } }));
  }
  await assert.rejects(hub.registerProject("b".repeat(32), request));
  for (const key of ["archived", "needs_access"]) {
    parent[key] = true;
    await assert.rejects(hub.registerProject(machine, request));
    parent[key] = false;
  }
  const write = vault.write;
  vault.write = async () => { throw Error("unavailable"); };
  await assert.rejects(hub.registerProject(machine, request));
  assert.equal(hub.projects.size, 1);
  vault.write = write;
  await hub.registerProject(machine, request);
  await hub.registerProject(machine, { ...request, name: "Ignored" });
  assert.equal(hub.projects.size, 2);
  assert.equal(hub.projects.get(project).name, "Example");
  const added = [...hub.projects.values()].find(p => p.cwd === request.cwd);
  assert.equal(added.name, "Workshop");
  assert.equal(added.machine_id, machine);
  assert.equal("general" in added, false);
  const config = hub.config(hub.machines.get(machine), []);
  assert.equal(config.project_registration, true);
  assert.ok(config.projects.some(p => p.id === added.id));
  const changed = await hub.update({ type: "save_project", request_id: "rename",
    project: { ...added, name: "Renamed", make_general: true } });
  assert.equal(changed, machine);
  assert.equal("general" in hub.projects.get(added.id), false);
  await hub.registerProject(machine, request);
  assert.equal(hub.config(hub.machines.get(changed), []).projects.find(p => p.id === added.id).name, "Renamed");
});

test("registration commits one local parent link with its child, never a partial or stale result", async () => {
  const { vault, hub, machine, project, parent } = catalog();
  const next = { selection: parent, id: "e".repeat(32), project_id: project, source: parent.id, run_id: parent.run_id,
    archive_seen: 0, cwd: "/example/.weft/worktrees/test", worktree: "test" };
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

test("client choices commit with the thread and stay scoped to one machine and harness", async () => {
  const { hub, machine, preset, project, records, vault } = catalog();
  const provider_id = "e".repeat(32), other = "f".repeat(32);
  hub.presets.set(other, { id: other, machine_id: machine, cli: "claude" });
  await hub.providerIndex(machine, [provider_id], null, []);
  const create = (id, provider) => hub.start({ type: "create_session", preset_id: id, project_id: project,
    model: "sample", worktree: null, effort: "medium", provider_id: provider }, "r").session;
  const codex = create(preset, provider_id);
  const claude = create(other);
  const defaults = () => hub.config(hub.machines.get(machine), []).thread_defaults;
  assert.equal(defaults(), undefined);
  await hub.commitChoice(codex);
  await hub.commitChoice(claude);
  assert.deepEqual(defaults().map(c => [c.preset_id, c.provider_id]), [[other, undefined], [preset, provider_id]]);
  assert.deepEqual(defaults(), records.get(machine).thread_defaults);
  assert.equal(hub.config({ id: "1".repeat(32), purged: [] }, []).thread_defaults, undefined);
  await hub.commitChoice({ ...codex, run_id: "0".repeat(32) });
  const child = { ...create(preset), model: "temporary" };
  await hub.commit([child]);
  await hub.update({ type: "tune_session", id: child.id, run_id: child.run_id, archive_seen: 0, effort: "low" });
  assert.equal(defaults()[0].preset_id, other);
  assert.deepEqual(defaults()[1], { preset_id: preset, provider_id, model: "sample", effort: "low" });
  await hub.commitChoice({ ...child, run_id: "7".repeat(32) });
  assert.equal(hub.sessions.get(child.id).effort, "low");
  assert.equal(hub.presets.get(preset).last_effort, "low");
  assert.equal(defaults()[1].effort, "low");
  await hub.commitChoice(create(preset));
  assert.equal(defaults()[0].provider_id, undefined);
  await hub.commitChoice(create(preset, provider_id));
  hub.sessions.clear();
  assert.ok(await hub.providerIndex(machine, [], provider_id, []));
  assert.deepEqual(defaults().map(c => c.preset_id), [other]);
  vault.write = async () => { throw new Error("disk full"); };
  await assert.rejects(hub.commitChoice(create(preset)));
  assert.deepEqual(defaults().map(c => c.preset_id), [other]);
});

test("a provider belongs to one thread and can be chosen with any installed harness", async () => {
  const { hub, machine, preset, parent, project } = catalog();
  const other = "f".repeat(32), provider_id = "e".repeat(32);
  hub.presets.set(other, { id: other, machine_id: machine, cli: "claude" });
  const choice = { type: "create_session", preset_id: preset, project_id: project, model: "sample",
    worktree: null, effort: "medium", provider_id };
  assert.throws(() => hub.start(choice, "r"));
  await hub.providerIndex(machine, [provider_id], null, []);
  for (const preset_id of [preset, other]) {
    const { session } = hub.start({ ...choice, preset_id }, "r");
    assert.equal(session.provider_id, provider_id);
    assert.equal(session.effort, "medium");
  }
  assert.equal(hub.presets.size, 2);
  assert.equal(parent.provider_id, undefined);
  assert.throws(() => hub.start({ ...choice, effort: "invalid" }, "r"));
  assert.throws(() => hub.start({ ...choice, provider_id: "" }, "r"));
  const next = { id: "1".repeat(32), source: parent.id, run_id: parent.run_id, archive_seen: 0,
    project_id: project, cwd: parent.cwd, worktree: null, selection: { ...choice, preset_id: other } };
  const registered = hub.registerThread(machine, next);
  assert.equal(registered.preset_id, other);
  assert.equal(registered.forked_from, null);
  assert.equal(registered.provider_id, provider_id);
  assert.equal(await hub.providerIndex(machine, [], provider_id, [registered]), false);
  hub.sessions.set(registered.id, registered);
  assert.equal(await hub.providerIndex(machine, [], provider_id, []), false);
  hub.sessions.delete(registered.id);
  assert.equal(await hub.providerIndex(machine, [], provider_id, []), true);
  assert.throws(() => hub.start(choice, "stale"));
  assert.throws(() => hub.registerThread(machine, next));
  assert.throws(() => hub.registerThread(machine, { ...next, selection: { ...choice, preset_id: provider_id } }));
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

test("only linked listeners receive event cursors, including a local pair and an isolated origin", async () => {
  const { routes, machines, link, add, activate } = fixture();
  await add();
  assert.equal(routes.listeners("x", machines).size, 0);
  await activate();
  assert.deepEqual([...routes.listeners("x", machines)], ["b"]);
  machines.get("a").endpoint.isolated = true;
  assert.equal(routes.listeners("x", machines).size, 0);
  assert.deepEqual([...routes.listeners("y", machines)], ["a"]);
  routes.retire(new Map(), new Set(["x"]), new Set())();
  assert.equal(routes.listeners("y", machines).size, 0);
  link.to = "a";
  await add();
  await activate();
  assert.deepEqual([...routes.listeners("x", machines)], ["a"]);
});

test("event replay, old owners and restored runs never advance a subscription", async () => {
  const { hub, parent, machine, records } = catalog();
  const events = { ...hub.marks(parent), complete: 20 };
  const status = { id: parent.id, state: "idle", through: 20, events };
  assert.equal(await hub.status("wrong", status), undefined);
  assert.equal((await hub.status(machine, status)).complete, 20);
  assert.equal(await hub.status(machine, status), undefined);
  assert.equal(await hub.status(machine, { ...status, through: 19, events: { ...events, complete: 19 } }), undefined);
  const ask = { ...status, state: "running", events: { ...events, input: 22 }, question_seq: 22, through: 23 };
  assert.equal((await hub.status(machine, ask)).input, 22);
  assert.equal(await hub.status(machine, { ...ask, through: 24 }), undefined);
  const replay = { ...status, through: null, events: { ...events, failed: 25, stopped: 26 } };
  assert.equal(await hub.status(machine, { ...replay, events: { ...replay.events, archive: 2 } }), undefined);
  assert.equal((await hub.status(machine, replay)).failed, 25);
  assert.equal(await hub.status(machine, replay), undefined);
  const saved = records.get(parent.id);
  assert.equal(saved.events.input, 22);
  assert.equal(saved.events.stopped, 26);
  assert.equal(saved.events.complete, 20);
  assert.equal(hub.marks({ ...saved, archive_revision: 2 }).complete, 0);
  assert.equal(hub.marks({ ...saved, run_id: "new" }).input, 0);
});

test("archive accepts explicit read routes only and restore revokes them", async () => {
  const { hub, parent, machine } = catalog();
  const remote = "e".repeat(32), preset = "f".repeat(32);
  hub.machines.set(remote, { id: remote, endpoint: {}, online: true });
  hub.presets.set(preset, { id: preset, machine_id: remote });
  const target = { ...parent, preset_id: preset, id: "1".repeat(32), archived: "stamp", archive_revision: 7 };
  hub.sessions.set(target.id, target);
  const link = { scope: "2".repeat(64), source: { id: parent.id, run_id: parent.run_id, archive_seen: 0 },
    target: { id: target.id, run_id: target.run_id, archive_seen: 7 }, from: machine, to: remote, collaborate: true };
  await assert.rejects(hub.link("client", { links: [link] }));
  await hub.link("client", { links: [{ ...link, collaborate: false }] });
  assert.equal(hub.references.allows(machine, remote), true);
  await hub.commit([{ ...target, archived: null }]);
  assert.equal(hub.references.allows(machine, remote), false);
});

test("a local archive selection never becomes a partner and is revoked with the client", async () => {
  const { routes, machines, vault, link, view } = fixture();
  const archived = { ...link, to: link.from, collaborate: false };
  await routes.add(vault, "client", [archived], machines,
    (rev, _, readOnly) => rev.id === link.source.id || readOnly);
  await routes.update(vault, "a", "activate", [link.scope]);
  assert.equal(view().links.length, 1);
  assert.deepEqual(view().active, []);
  assert.equal(routes.listeners("y", machines).size, 0);
  routes.retire(new Map(), new Set(), new Set(), "client")();
  assert.deepEqual(view().links, []);
});

test("loading never merges harnesses, rewrites bindings or publishes an unsupported preset", async () => {
  const { hub, machine, project, preset, parent } = catalog();
  const other = "1".repeat(32), provider_id = "2".repeat(32);
  const records = [
    { ...hub.machines.get(machine), endpoint: { isolated: false }, online: false, project_order: [] },
    { ...hub.projects.get(project), general: true },
    { ...hub.presets.get(preset), created_at: 1 },
    { ...hub.presets.get(preset), id: other, created_at: 2 },
    { ...parent, preset_id: other, provider_id, needs_access: false },
  ];
  const create = () => new Catalog({
    async *entries() { yield* structuredClone(records); },
    async read() {},
    write: () => assert.fail("unexpected catalog write"),
  }, () => assert.fail("premature snapshot"), () => {});
  const index = create();
  await index.load();
  assert.deepEqual([...index.presets.keys()], [preset, other]);
  assert.deepEqual(index.projects.get(project), hub.projects.get(project));
  assert.equal(index.sessions.get(parent.id).preset_id, other);
  assert.equal(index.sessions.get(parent.id).provider_id, provider_id);
  for (const binding of [{ native_auth: true }, { provider_id }]) {
    records.push({ ...records[2], ...binding });
    await assert.rejects(create().load(), /unsupported preset layout/);
    records.pop();
  }
});

test("archiving a mentioned thread preserves only the original client's read direction", async () => {
  for (const local of [true, false]) {
    const { hub, vault, machine, parent, preset, records } = catalog();
    const to = local ? machine : "e".repeat(32);
    const other = local ? preset : "f".repeat(32);
    if (!local) {
      hub.machines.set(to, { id: to, endpoint: {}, online: true });
      hub.presets.set(other, { id: other, machine_id: to });
    }
    const target = { ...parent, id: "1".repeat(32), preset_id: other };
    hub.sessions.set(target.id, target);
    const link = { scope: "2".repeat(64), source: { id: parent.id, run_id: parent.run_id, archive_seen: 0 },
      target: { id: target.id, run_id: target.run_id, archive_seen: 0 }, from: machine, to, collaborate: true };
    await hub.link("client", { links: [link, { ...link, scope: "3".repeat(64) }] });
    await hub.references.update(vault, machine, "activate", [link.scope]);
    const view = () => hub.references.routes(machine, hub.machines, new Set([link.scope]));
    await hub.commit([{ ...target, title: parent.title }]);
    assert.ok(view().active.length);
    const archived = { ...target, archived: "stamp", archive_revision: 9 };
    const write = vault.write;
    vault.write = async () => { throw Error("unavailable"); };
    await assert.rejects(hub.commit([archived]));
    assert.ok(view().active.length);
    vault.write = write;
    await hub.commit([archived]);
    const read = { ...link, target: { ...link.target, archive_seen: 9 }, collaborate: false };
    assert.deepEqual(view().links, [read]);
    assert.deepEqual(view().active, []);
    assert.deepEqual(records.get(link.scope), { issuer: "client", link: read, active: true, archivedFrom: "mention" });
    assert.equal(records.has("3".repeat(64)), false);
    assert.equal(hub.references.allows(to, machine), false);
    if (!local) assert.deepEqual(view().revoked, ["r" + link.scope]);
    await hub.commit([{ ...archived, archived: null }]);
    assert.deepEqual(view().links, []);
  }
});

test("manual unread marks survive read receipts and clear only on the observed revision", async () => {
  const events = [];
  const { hub, parent, machine, records } = catalog(message => events.push(message));
  const thread = { id: parent.id, run_id: parent.run_id, archive_seen: 0 };
  const toggle = previous => hub.update({ type: "toggle_unread_mark", ...thread, previous });
  const read = notice => hub.update({ type: "mark_read", ...thread, notice });
  const current = () => hub.sessions.get(parent.id);
  assert.ok(hub.snapshot().features.includes("unread_marks"));
  assert.ok(hub.snapshot().features.includes("agy_effort"));
  await toggle(null);
  const first = current().unread_mark;
  assert.ok(first);
  await toggle(null);
  assert.equal(records.get(parent.id).unread_mark, first);
  assert.equal(current().updated_at, parent.updated_at);
  assert.equal(current().notice, undefined);
  assert.deepEqual(events.map(e => e.type), ["session_changed"]);
  await hub.status(machine, { id: parent.id, state: "running", through: 5, question_seq: 4 });
  const ticket = current().notice;
  assert.ok(ticket);
  await read(ticket);
  assert.equal(current().unread_mark, first);
  await toggle(first);
  assert.equal(current().unread_mark, undefined);
  await toggle(null);
  const second = current().unread_mark;
  assert.ok(second && second !== first);
  await toggle(first);
  assert.equal(current().unread_mark, second);
  await hub.status(machine, { id: parent.id, state: "idle", through: 10 });
  const done = current().notice;
  await toggle(second);
  assert.ok(done && current().unread);
  assert.equal(current().notice, done);
  assert.equal(events.filter(e => e.type === "notify").length, 2);
  await assert.rejects(hub.update({ type: "toggle_unread_mark", ...thread, previous: null, archive_seen: 1 }));
  await toggle(null);
  await hub.update({ type: "archive_session", ...thread, restore: null });
  assert.equal(current().unread_mark, undefined);
  assert.equal(current().notice, done);
  await assert.rejects(hub.update({ type: "toggle_unread_mark", ...thread,
    previous: null, archive_seen: current().archive_revision }));
});

test("a live question survives completion and repeats do not issue another notice", async () => {
  const notices = [];
  const { hub, machine, parent } = catalog(message => {
    if (message.type === "notify") notices.push(message);
  });
  const status = (question_seq, state = "running") =>
    hub.status(machine, { id: parent.id, state, through: state === "running" ? 0 : 26, question_seq });
  await status(20);
  await status(20);
  await status(22);
  const ticket = hub.sessions.get(parent.id).notice;
  await status(22, "idle");
  assert.equal(hub.sessions.get(parent.id).notice, ticket);
  assert.equal(hub.sessions.get(parent.id).unread, true);
  await status(20, "idle");
  assert.deepEqual(notices.map(n => n.state), ["running", "running"]);
  await status(null, "idle");
  assert.equal(hub.sessions.get(parent.id).unread, false);
  await status(null);
  await status(null, "idle");
  assert.equal(notices.at(-1).state, "idle");
});

test("registration and reconnect leave an empty project list empty", async () => {
  const { hub } = catalog();
  const id = "f".repeat(32);
  const hello = { machine_id: id, room: "e".repeat(32), clis: ["codex"], name: "Workshop", os: "linux",
    version: "0.1.21", workspace: "/example" };
  const projects = () => [...hub.projects.values()].filter(p => p.machine_id === id);
  await hub.register(id, "public", hello);
  assert.deepEqual(projects(), []);
  assert([...hub.presets.values()].some(p => p.machine_id === id));
  const manual = { id: "8".repeat(32), machine_id: id, cwd: hello.workspace, name: "Manual" };
  hub.projects.set(manual.id, manual);
  await hub.register(id, "public", hello);
  assert.deepEqual(projects(), [manual]);
});

test("only the originating live link can archive, then explicitly purge, a child", async () => {
  for (const local of [true, false]) {
    const { hub, machine, parent, preset } = catalog();
    const to = local ? machine : "e".repeat(32), other = local ? preset : "f".repeat(32);
    if (!local) {
      hub.machines.set(to, { id: to, online: true, endpoint: {}, purged: [] });
      hub.presets.set(other, { id: other, machine_id: to });
    }
    const id = "1".repeat(32);
    const child = { ...parent, id, run_id: id, preset_id: other };
    const source = { id: parent.id, run_id: parent.run_id, archive_seen: 0 };
    const target = { id, run_id: id, archive_seen: 0 };
    const request = { type: "delete_thread", request_id: "0".repeat(32), source, target, scope: "", purge: false };
    const change = (m = {}) => hub.deletion(machine, { ...request, ...m });
    hub.sessions.set(id, child);
    assert.throws(() => change());
    hub.sessions.delete(id);
    await hub.registerChild(to, parent, child);
    request.scope = hub.references.routes(machine, hub.machines).links[0].scope;
    assert.throws(() => change({ target: source }));
    assert.throws(() => change({ source: { ...source, archive_seen: 1 } }));
    assert.throws(() => change({ purge: true }), /archive first/);
    assert.throws(() => hub.deletion(to, { ...request, source: target, target: source }));
    if (!local) {
      hub.machines.get(to).endpoint.isolated = true;
      assert.throws(() => change());
      hub.machines.get(to).endpoint.isolated = false;
    }
    child.state = "running";
    await assert.rejects(hub.update(change()), /stop running/);
    child.state = "idle";
    await hub.update(change());
    assert.ok(hub.sessions.get(id).archived);
    assert.throws(() => change());
    assert.deepEqual(hub.references.routes(machine, hub.machines).links, []);
    assert.equal(hub.references.allows(machine, to), false);
    assert.throws(() => change({ purge: true }));
    const archived = hub.references.routes(machine, hub.machines).purge[0];
    assert.equal(archived.scope, request.scope);
    const purge = change({ target: archived.target, purge: true });
    await hub.update(purge);
    assert.equal(hub.sessions.has(id), false);
    assert.ok(hub.machines.get(to).purged.includes(id));
    assert.throws(() => change({ purge: true }));
  }
});

test("only a committed outgoing mention counts and restoring invalidates deletion", async () => {
  const { hub, machine, parent, vault } = catalog();
  const id = "1".repeat(32);
  const source = { id: parent.id, run_id: parent.run_id, archive_seen: 0 };
  const target = { id, run_id: id, archive_seen: 0 };
  const link = { from: machine, to: machine, source, target, scope: "f".repeat(64), collaborate: true };
  hub.sessions.set(id, { ...parent, id, run_id: id });
  const request = { type: "delete_thread", request_id: "0".repeat(32), source, target, scope: link.scope, purge: false };
  await hub.link("client", { links: [link] });
  const change = (m = {}) => hub.deletion(machine, { ...request, ...m });
  assert.throws(() => change());
  await hub.references.update(vault, machine, "retain", [link.scope]);
  assert.throws(() => change());
  await hub.references.update(vault, machine, "activate", [link.scope]);
  assert.throws(() => change({ source: target, target: source }));
  const archive = change();
  await hub.update(archive);
  assert.throws(() => change({ purge: true }));
  const archived = hub.references.routes(machine, hub.machines).purge[0].target;
  const purge = change({ target: archived, purge: true });
  await hub.update({ ...archive, restore: purge.stamp, archive_seen: hub.sessions.get(id).archive_revision });
  assert.throws(() => change());
  await assert.rejects(hub.update(purge));
  await assert.rejects(hub.update(archive));
  const fresh = { ...link, target: archived, scope: "3".repeat(64) };
  await hub.link("client", { links: [fresh] });
  await hub.references.update(vault, machine, "activate", [fresh.scope]);
  assert.throws(() => change({ target: archived }));
  await hub.update(change({ target: archived, scope: fresh.scope }));
  assert.throws(() => change({ target: archived, purge: true }));
  assert.throws(() => change({ target: archived, scope: fresh.scope, purge: true }));
});

test("Git discovery opens a branch without requesting a new checkout or needing a donor thread", () => {
  const { hub, machine, project, preset, parent } = catalog();
  const host = hub.machines.get(machine);
  const create = { type: "create_session", preset_id: preset, project_id: project, model: "sample",
    worktree: null, reuse: { branch: "feat/test", stamp: "a".repeat(32) } };
  assert.ok(hub.snapshot().features.includes("worktree_discovery"));
  host.version = "0.1.32";
  assert.throws(() => hub.start(create, "request"));
  host.worktree_discovery = true;
  assert.throws(() => hub.start({ ...create, worktree: "new" }, "request"));
  assert.throws(() => hub.start({ ...create, reuse: { ...create.reuse, branch: "" } }, "request"));
  assert.throws(() => hub.start({ ...create, reuse: { branch: "feat/test" } }, "request"));
  assert.deepEqual(hub.start(create, "request").command, {
    type: "make_worktree", request_id: "request", project_id: project, branch: "feat/test", cwd: parent.cwd, existing: create.reuse,
  });
  const edit = { ...create, type: "continue_session", id: parent.id, run_id: parent.run_id, archive_seen: 0 };
  const change = hub.start(edit, "request");
  assert.deepEqual(change.command.existing, create.reuse);
  assert.equal(change.command.checkout, false);
  assert.equal(change.command.next.worktree, "feat/test");
  assert.equal(hub.start({ ...edit, reuse: null, worktree: "feat/test" }, "request").command.checkout, true);
});

test("legacy cross-thread choices use discovery when available and retain the donor revision", () => {
  const { hub, machine, project, preset, parent } = catalog();
  const donor = { ...parent, id: "f".repeat(32), worktree: "topic", cwd: "/example/.weft/worktrees/topic" };
  const reuse = { id: donor.id, run_id: donor.run_id, archive_seen: 0 };
  hub.sessions.set(donor.id, donor);
  const create = { type: "create_session", preset_id: preset, project_id: project, model: "sample",
    worktree: null, reuse };
  assert.equal(hub.start(create, "request").command, null);
  hub.machines.get(machine).worktree_discovery = true;
  const edit = { ...create, type: "continue_session", id: parent.id, run_id: parent.run_id, archive_seen: 0 };
  for (const request of [create, edit]) {
    const { command, session } = hub.start(request, "request");
    assert.deepEqual(command.existing, reuse);
    assert.equal(session.cwd, parent.cwd);
    assert.equal(session.worktree, donor.worktree);
  }
  assert.equal(hub.start({ ...edit, ...reuse }, "request").command.existing, undefined);
  assert.ok(hub.hasCheckoutBinding(donor, reuse));
  hub.sessions.set(donor.id, { ...donor, run_id: "e".repeat(32) });
  assert.ok(!hub.hasCheckoutBinding(donor, reuse));
});

test("Windows donor validation accepts Git separators and preserves component case", () => {
  const { hub, machine, parent } = catalog();
  const donor = { ...parent, cwd: "C:/repo/.weft\\worktrees\\Topic", worktree: "topic" };
  const reuse = { id: donor.id, run_id: donor.run_id, archive_seen: 0 };
  const target = { ...donor, cwd: "C:/repo/.weft/worktrees/Topic" };
  hub.sessions.set(donor.id, donor);
  assert.ok(!hub.hasCheckoutBinding(target, reuse));
  hub.machines.get(machine).os = "windows";
  assert.ok(hub.hasCheckoutBinding(target, reuse));
  assert.ok(!hub.hasCheckoutBinding({ ...target, cwd: target.cwd.toLowerCase() }, reuse));
});

test("a restored checkout still needs a live binding when preparation completes", () => {
  const { hub, parent } = catalog();
  const tree = { ...parent, worktree: "draft", cwd: "/example/.weft/worktrees/draft" };
  const target = { ...tree, id: "b".repeat(32) };
  const bound = (changes) => {
    hub.sessions.set(parent.id, { ...tree, ...changes });
    return hub.hasCheckoutBinding(target);
  };
  assert.equal(bound({}), true);
  for (const change of [{ archived: "old" }, { needs_access: true }, { cwd: "/other" },
    { project_id: "other" }, { worktree: "renamed" }]) assert.equal(bound(change), false);
});

test("project imports bind shared checkouts to one validated location", async () => {
  const { hub, machine, parent, project, preset } = catalog();
  hub.machines.get(machine).project_order = [];
  hub.sessions.clear();
  hub.projects.clear();
  const space = { machine_id: machine, order: [],
    projects: [{ id: project, name: "Example", cwd: "/example", created_at: 1 }],
    presets: [{ ...hub.presets.get(preset), created_at: 1 }],
    sessions: [{ ...parent, worktree: "topic/a", cwd: "/example/.weft/worktrees/elsewhere",
      forked_from: null, created_at: 1, updated_at: 1 }] };
  const install = () => hub.restore({ type: "import_project", source: "1".repeat(32), space }, true);
  await assert.rejects(install());
  const { createHash } = await import("node:crypto");
  space.sessions[0].cwd = "/example/.weft/worktrees/weft-" + createHash("sha256").update("topic/a").digest("hex");
  const shared = { ...space.sessions[0], id: "e".repeat(32), worktree: "old" };
  const moved = { ...space.sessions[0], id: "f".repeat(32), cwd: shared.cwd + "-2" };
  space.sessions.push(shared, moved);
  await assert.rejects(hub.restore({ type: "import_project", source: "1".repeat(32),
    space: { ...space, sessions: [{ ...space.sessions[0], cwd: shared.cwd + "-3" }] } }, true));
  await install();
  assert.equal(hub.machines.get(machine).guarded_cleanup, true);
  assert.equal(hub.sessions.get(parent.id).cwd, space.sessions[0].cwd);
  assert.equal(hub.sessions.get(shared.id).cwd, space.sessions[0].cwd);
  assert.equal(hub.sessions.get(moved.id).cwd, moved.cwd);
});

test("index recovery keeps cleanup protection on the replacement machine", async () => {
  const { hub, machine, project, parent, preset } = catalog();
  const replacement = "1".repeat(32);
  const old = hub.machines.get(machine);
  old.guarded_cleanup = true;
  hub.detach(machine).apply();
  hub.machines.set(replacement, { id: replacement, online: true, endpoint: {}, clis: ["codex"], purged: [] });
  const space = { machine_id: replacement, order: [],
    projects: [{ id: project, name: "Example", cwd: parent.cwd, created_at: 1 }],
    presets: [{ ...hub.presets.get(preset), created_at: 1 }],
    sessions: [{ ...parent, forked_from: null, created_at: 1, updated_at: 1 }] };
  await hub.restore({ type: "restore_space", replaces: machine, index_only: true, space }, true);
  assert.equal(hub.machines.get(replacement).guarded_cleanup, true);
});

test("a downgraded daemon cannot purge manually created checkouts", async () => {
  const { hub, machine, project, parent } = catalog();
  const move = { project_id: project, worktree: "manual", ticket: "e".repeat(32), stamp: "b".repeat(32),
    run_id: parent.run_id, archive_seen: 0 };
  const { session } = hub.relocate(machine, parent.id, move, "request");
  await hub.commitChoice(session, { locationOnly: true, existing: true });
  const host = hub.machines.get(machine);
  const stamp = "f".repeat(32);
  const remove = { type: "delete_archived", id: parent.id, stamp };
  hub.sessions.get(parent.id).archived = stamp;
  host.version = "0.1.32";
  host.purged = ["9".repeat(32)];
  host.rejected = ["8".repeat(32)];
  assert.deepEqual(hub.config(host, []).purged, host.rejected);
  assert.throws(() => hub.archiveTarget(remove), /update daemon/);
  host.worktree_discovery = true;
  assert.deepEqual(hub.config(host, []).purged, [...host.purged, ...host.rejected]);
  assert.equal(hub.archiveTarget(remove).session.id, parent.id);
});

test("a location-only request preserves a tune made while the daemon checks Git", async () => {
  const { hub, machine, project, parent } = catalog();
  const revision = { id: parent.id, run_id: parent.run_id, archive_seen: 0 };
  const { session } = hub.relocate(machine, parent.id, {
    ...revision, project_id: project, worktree: "topic/a", ticket: "e".repeat(32), stamp: "b".repeat(32),
  }, "request");
  await hub.update({ type: "tune_session", ...revision, effort: "high" });
  await hub.commitChoice(session, { locationOnly: true });
  assert.equal(hub.sessions.get(parent.id).effort, "high");
  assert.equal(hub.sessions.get(parent.id).worktree, "topic/a");
});

test("turn-end location changes preserve the current selection and require the owning idle revision", () => {
  const { hub, machine, project, parent } = catalog();
  const move = { project_id: project, worktree: "topic/a", ticket: "e".repeat(32), stamp: "b".repeat(32),
    run_id: parent.run_id, archive_seen: 0 };
  const change = (patch = {}) => hub.relocate(machine, parent.id, { ...move, ...patch }, "request");
  const { session, command } = change();
  assert.deepEqual(session, { ...parent, run_id: session.run_id, worktree: move.worktree });
  assert.notEqual(session.run_id, parent.run_id);
  assert.equal(command.ticket, move.ticket);
  assert.equal(command.checkout, false);
  assert.deepEqual(command.existing, { branch: move.worktree, stamp: move.stamp });
  assert.throws(() => change({ stamp: null }));
  assert.throws(() => hub.relocate("f".repeat(32), parent.id, move, "request"));
  assert.throws(() => change({ archive_seen: 1 }));
  assert.throws(() => change({ run_id: "f".repeat(32) }));
  assert.throws(() => change({ worktree: null }));
  const other = "1".repeat(32);
  hub.projects.set(other, { id: other, machine_id: "2".repeat(32), cwd: "/other" });
  assert.throws(() => change({ project_id: other }));
  hub.projects.get(other).machine_id = machine;
  assert.equal(change({ project_id: other, worktree: null }).session.cwd, "/other");
  for (const patch of [{ state: "running" }, { state: "needs_input" }, { background: true },
    { archived: "old" }, { needs_access: true }]) {
    hub.sessions.set(parent.id, { ...parent, ...patch });
    assert.throws(() => change());
  }
});
