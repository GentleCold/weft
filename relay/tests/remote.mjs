import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createServer } from "vite";

const vite = await createServer({
  configFile: false, envDir: false,
  server: { middlewareMode: true, watch: null, hmr: false, ws: false },
  optimizeDeps: { noDiscovery: true },
});
after(() => vite.close());
const { Remote } = await vite.ssrLoadModule("/src/remote.ts");
const { Catalog } = await vite.ssrLoadModule("/src/catalog.ts");
const { Access } = await vite.ssrLoadModule("/src/access.ts");
const { digest, random } = await vite.ssrLoadModule("/src/vault.ts");

const from = random(), to = random();
const source = { id: random(), run_id: random(), archive_seen: 4 };
const turn = random();
const directory = random(32);
const project = { id: random(), machine_id: to, cwd: "/workspace", general: true, name: "Workshop" };
const preset = { id: random(), machine_id: to, name: "Local", cli: "codex" };

function fixture(t) {
  const sent = [];
  const catalog = {
    owner: () => from,
    sessions: new Map([[source.id, { ...source, archive_revision: 4 }]]),
    machines: new Map([from, to].map((id) => [id, { id, online: true, clis: ["codex"], endpoint: { isolated: false } }])),
    projects: new Map([[project.id, project]]), presets: new Map([[preset.id, preset]]),
    selection: (_, value) => value,
    start: () => ({ session: { project_id: project.id } }),
  };
  const remote = new Remote(catalog, (id, message) => sent.push({ id, ...message }));
  t.after(() => remote.end(from));
  async function prepare(patch = {}, physical = directory) {
    const req = { request_id: random(), from, to, source, turn, kind: "exec", digest: random(32),
      project: patch.kind === "projects" ? null : await digest(project.id), preset: null, ...patch };
    sent.length = 0;
    await remote.prepare(from, req);
    if (sent.at(-1)?.type === "inspect_remote") {
      await remote.inspected(to, req.request_id, sent.at(-1).challenge, physical);
    }
    const { ticket, scope, reason } = sent.at(-1);
    if (!ticket) return { reason };
    return { ticket, scope, finish: () => remote.finish(from, req.request_id) };
  }
  return { catalog, remote, prepare, sent };
}

test("even a legacy default cannot select a remote directory implicitly", async (t) => {
  const { prepare, sent } = fixture(t);
  for (const kind of ["exec", "create"]) {
    assert.match((await prepare({ kind, project: null })).reason, /--project/);
    assert.deepEqual(sent.map(row => row.type), ["remote_closed"]);
  }
  assert.equal((await prepare({ project: await digest(project.name) })).ticket.project.id, project.id);
});

test("execution gets a fresh one-use route without waiting for a client", async (t) => {
  const { remote, prepare } = fixture(t);
  const job = await prepare();
  assert.equal(job.scope, "once");
  assert(remote.allows(from, to));
  assert(!remote.allows(to, from));
  job.finish();
  assert(!remote.allows(from, to));
  const repeated = await prepare(job.ticket.request);
  assert.notEqual(job.ticket.challenge, repeated.ticket.challenge);
  assert.equal(repeated.scope, "once");
  remote.end(from, turn);
  assert(!remote.allows(from, to));
});

test("only a claimed creation can register a thread", async (t) => {
  const { remote, prepare } = fixture(t);
  assert.equal((await prepare({ kind: "projects" })).scope, "once");
  const create = await prepare({ kind: "create", project: await digest(project.name) });
  const receipt = { ...source, selection: { preset_id: preset.id }, id: create.ticket.request.request_id, remote: create.ticket.challenge,
    source: source.id, project_id: project.id, cwd: project.cwd, worktree: null, retire: false };
  assert.throws(() => remote.register(to, receipt));
  assert.equal(create.scope, "once");
  remote.claim(to, receipt.id, receipt.remote);
  for (const patch of [{ remote: random() }, { run_id: random() }, { archive_seen: 5 }, { source: random() },
    { cwd: "/" }, { selection: { preset_id: random() } }, { worktree: "branch" }, { project_id: random() }]) {
    assert.throws(() => remote.register(to, { ...receipt, ...patch }));
  }
  assert.equal(remote.register(to, receipt).project_id, project.id);
  remote.end(from, turn);
  assert(!remote.allows(from, to));
});

test("both peers, the originating thread and the destination directory can invalidate a route", async (t) => {
  for (const boundary of [from, to, source.id, project.id]) {
    const { remote, prepare } = fixture(t);
    await prepare();
    const commit = remote.retire(new Map([[boundary, undefined]]), new Set([boundary]), new Set([boundary]));
    assert(remote.allows(from, to));
    commit();
    assert(!remote.allows(from, to));
  }
});

test("reject stale, archived and isolated sources, ambiguous projects and revoked access", async (t) => {
  const { catalog, remote, prepare } = fixture(t);
  assert((await prepare({ source: { ...source, archive_seen: 3 } })).reason);
  assert((await prepare({ source: { ...source, run_id: random() } })).reason);
  const session = catalog.sessions.get(source.id);
  session.archived = "sealed";
  assert((await prepare()).reason);
  session.archived = null;
  for (const m of catalog.machines.values()) {
    m.endpoint.isolated = true;
    assert((await prepare()).reason);
    m.endpoint.isolated = false;
  }
  catalog.projects.set("duplicate", { ...project, id: random() });
  assert.match((await prepare({ project: await digest(project.name) })).reason, /Ambiguous/);
  await prepare({ project: await digest(project.id) });
  remote.end(to);
  assert(!remote.allows(from, to));
});

test("a directory inspection cannot be forged or replayed after disconnect", async (t) => {
  const { remote, sent } = fixture(t);
  const key = random();
  await remote.prepare(from, { request_id: key, from, to, source, turn, kind: "exec", digest: random(32),
    project: await digest(project.id), preset: null });
  const challenge = sent.at(-1).challenge;
  remote.inspected(from, key, challenge, directory);
  remote.inspected(to, key, random(), directory);
  assert(!remote.allows(from, to));
  remote.claim(to, key, challenge);
  assert(!sent.some((m) => m.type === "remote_claimed"));
  remote.end(from);
  remote.inspected(to, key, challenge, directory);
  assert(!remote.allows(from, to));
});

test("an old cancel cannot close another job with the same request ID", async (t) => {
  const { remote, prepare } = fixture(t);
  const first = await prepare();
  const job = first.ticket.request.request_id;
  first.finish();
  const next = await prepare({ request_id: job });
  assert(!remote.stop(job, first.ticket.challenge));
  assert(remote.allows(from, to));
  assert(remote.stop(job, next.ticket.challenge));
  assert(!remote.allows(from, to));
});

test("only the target can claim a live ticket and only once, even after a relay upgrade", async (t) => {
  const { remote, prepare, sent } = fixture(t);
  const first = await prepare();
  const { request: { request_id: key }, challenge } = first.ticket;
  const claims = () => sent.filter((m) => m.type === "remote_claimed").length;
  remote.claim(from, key, challenge);
  remote.claim(to, key, random());
  assert.equal(claims(), 0);
  assert(remote.allows(from, to));
  remote.claim(to, key, challenge);
  remote.claim(to, key, challenge);
  assert.equal(claims(), 1);
  assert(!remote.allows(from, to));
  const second = await prepare();
  assert(remote.allows(from, to));
  second.finish();
  remote.claim(to, second.ticket.request.request_id, second.ticket.challenge);
  assert.equal(claims(), 0);
});

test("a machine invitation can require isolation before registration", async () => {
  const owner = random(), verifier = random(32), signer = random(32);
  const records = new Map([["accounts", { owner, devices: [], tickets: [], generation: 1 }]]);
  const vault = {
    read: async (id) => records.get(id),
    write: async (rows) => { for (const [k, v] of rows) records.set(k, v); },
  };
  const access = await Access.load(vault, "", 0, random());
  const code = await access.invite("machine", true);
  const { challenge } = await access.enroll({ role: "machine", name: "Workshop", proof: await digest(verifier),
    public_key: random(32), relay_hash: random(32), code }, signer);
  assert.equal(access.approvals(owner).pending[0].isolated, true);
  await access.decide(owner, challenge, true, false);
  assert.equal((await access.verify({ challenge, verifier }, signer)).type, "enrolled");
  assert.equal(records.get("accounts").joining[0].device.initiallyIsolated, true);
  await assert.rejects(access.invite("client", true));
});

test("the catalog rejects persistent command grants without rewriting storage", async () => {
  const id = "remote-" + random();
  const writes = [];
  const load = (key) => new Catalog({
    async *entries() { yield { remote: { id: key } }; },
    read: async () => undefined,
    write: async (changes) => writes.push(...changes),
  }, () => {}, () => {}, () => {}).load();
  await assert.rejects(load("accounts"));
  await assert.rejects(load(id));
  assert.deepEqual(writes, []);
});
