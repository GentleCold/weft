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
const { binding } = await vite.ssrLoadModule("../app/src/lib/remote.ts");
const { digest, random } = await vite.ssrLoadModule("/src/vault.ts");

const from = random(), to = random(), issuer = random();
const source = { id: random(), run_id: random(), archive_seen: 4 };
const turn = random();
const directory = random(32);
const project = { id: random(), machine_id: to, cwd: "/workspace", general: true, name: "Workshop" };
const preset = { id: random(), machine_id: to, name: "Local", cli: "codex" };

function fixture(t, beforeWrite) {
  const sent = [], saved = new Map();
  const catalog = {
    owner: () => from,
    sessions: new Map([[source.id, { ...source, archive_revision: 4 }]]),
    machines: new Map([from, to].map((id) => [id, { id, online: true, endpoint: { isolated: false } }])),
    projects: new Map([[project.id, project]]), presets: new Map([[preset.id, preset]]),
    start: () => ({ session: { project_id: project.id } }),
  };
  const remote = new Remote(catalog, { async write(records, check) {
    await beforeWrite?.(remote);
    check?.();
    for (const [id, value] of records) value ? saved.set(id, value) : saved.delete(id);
  } }, (id, message) => sent.push({ id, ...message }), () => {});
  t.after(() => remote.end(from));
  async function prepare(patch = {}, physical = directory) {
    const req = { request_id: random(), from, to, source, turn, kind: "exec", digest: random(32),
      project: null, preset: null, ...patch };
    sent.length = 0;
    await remote.prepare(from, req);
    if (sent.at(-1)?.type === "inspect_remote") {
      await remote.inspected(to, req.request_id, sent.at(-1).challenge, physical);
    }
    const { ticket, scope, reason } = sent.at(-1);
    if (!ticket) return { reason };
    const reply = { type: "decide_remote", job: req.request_id, digest: await digest(binding(ticket)) };
    return { ticket, scope, finish: () => remote.finish(from, req.request_id),
      decide: (scope, digest = reply.digest) => remote.decide(issuer, { ...reply, digest, scope }) };
  }
  return { catalog, saved, remote, prepare, sent };
}

test("one exact decision, fresh challenge and direction per operation", async (t) => {
  const { remote, prepare } = fixture(t);
  const job = await prepare();
  await assert.rejects(job.decide("once", random(32)));
  assert(!remote.allows(from, to));
  await job.decide("once");
  assert(remote.allows(from, to));
  assert(!remote.allows(to, from));
  await assert.rejects(job.decide("thread"));
  job.finish();
  assert(!remote.allows(from, to));
  const repeated = await prepare(job.ticket.request);
  await assert.rejects(repeated.decide("once", await digest(binding(job.ticket))));
  await repeated.decide(null);
  assert(!remote.allows(from, to));
});

test("an exec grant never permits creation, listing, another directory or another turn", async (t) => {
  const { remote, prepare, saved } = fixture(t);
  const first = await prepare();
  await first.decide("turn");
  first.finish();
  assert.equal(saved.size, 0);
  const again = await prepare();
  assert.equal(again.scope, "turn");
  again.finish();
  for (const job of [await prepare({ turn: random() }), await prepare({}, random(32)),
    await prepare({ kind: "projects" })]) assert.equal(job.scope, null);
  const create = await prepare({ kind: "create", project: await digest(project.name) });
  await assert.rejects(create.decide("thread"));
  const receipt = { ...source, id: create.ticket.request.request_id, remote: create.ticket.challenge,
    source: source.id, project_id: project.id, cwd: project.cwd, fork: false, worktree: null, retire: false };
  assert.throws(() => remote.register(to, receipt));
  await create.decide("once");
  assert.throws(() => remote.register(to, receipt));
  remote.claim(to, receipt.id, receipt.remote);
  for (const patch of [{ remote: random() }, { run_id: random() }, { archive_seen: 5 }, { source: random() },
    { cwd: "/" }, { fork: true }, { worktree: "branch" }, { project_id: random() }]) {
    assert.throws(() => remote.register(to, { ...receipt, ...patch }));
  }
  assert.equal(remote.register(to, receipt).project_id, project.id);
  remote.end(from, turn);
  assert.equal(remote.snapshot().grants.length, 0);
  assert(!remote.allows(from, to));
});

test("isolation, revocation and archive invalidate grants in the same catalog transaction", async (t) => {
  for (const boundary of [from, to, issuer, source.id, project.id]) {
    const { remote, saved, prepare } = fixture(t);
    const job = await prepare();
    await job.decide("thread");
    assert.equal(saved.size, 1);
    job.finish();
    remote.end(from);
    assert.equal((await prepare({ turn: random() })).scope, "thread");
    const writes = new Map(boundary === project.id ? [[project.id, undefined]] : []);
    const commit = remote.retire(writes, new Set([boundary]), new Set([boundary]), boundary === issuer ? issuer : undefined);
    assert(writes.has([...saved.keys()][0]));
    assert(remote.allows(from, to));
    commit();
    assert(!remote.allows(from, to));
    assert.equal(remote.snapshot().grants.length, 0);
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
  const job = await prepare({ project: await digest(project.id) });
  await job.decide("thread");
  await remote.decide(issuer, { type: "revoke_remote", grant: remote.snapshot().grants[0].id });
  assert(!remote.allows(from, to));
});

test("concurrent cards cannot leave overlapping grants or resurrect a replaced checkout", async (t) => {
  const { prepare, remote, saved } = fixture(t);
  const first = await prepare(), second = await prepare();
  await first.decide("thread");
  await assert.rejects(second.decide("turn"));
  await second.decide(null);
  assert.equal(saved.size, 1);
  assert.equal((await prepare({}, random(32))).scope, null);
  assert.equal(saved.size, 0);
  assert(!remote.allows(from, to));
  assert.equal((await prepare()).scope, null);
});

test("a durable grant survives restart while active jobs and turn grants do not", async (t) => {
  const first = fixture(t);
  await (await first.prepare()).decide("thread");
  await (await first.prepare({ kind: "projects" })).decide("turn");
  const next = fixture(t);
  for (const grant of first.saved.values()) next.remote.load(structuredClone(grant));
  assert(!next.remote.allows(from, to));
  assert.equal((await next.prepare({ kind: "projects" })).scope, null);
  assert.equal((await next.prepare({ turn: random() })).scope, "thread");
  next.remote.end(to);
  assert(!next.remote.allows(from, to));
});

test("a control disconnect during encryption cannot leave a durable thread grant", async (t) => {
  const { remote, prepare, saved } = fixture(t, (hub) => hub.end(from));
  const first = await prepare();
  await assert.rejects(first.decide("thread"));
  assert.equal(saved.size, 0);
  assert.equal(remote.snapshot().grants.length, 0);
  assert(!remote.allows(from, to));
});

test("an old cancel cannot close another approval with the same request ID", async (t) => {
  const { remote, prepare } = fixture(t);
  const first = await prepare();
  const job = first.ticket.request.request_id;
  first.finish();
  const next = await prepare({ request_id: job });
  await next.decide("once");
  const stop = (challenge) => remote.decide(issuer, { type: "stop_remote", job, challenge });
  await assert.rejects(stop(first.ticket.challenge));
  assert(remote.allows(from, to));
  await stop(next.ticket.challenge);
  assert(!remote.allows(from, to));
});

test("only the target can claim a live ticket and only once, even after a relay upgrade", async (t) => {
  const { remote, prepare, sent } = fixture(t);
  const first = await prepare();
  const { request: { request_id: key }, challenge } = first.ticket;
  const claims = () => sent.filter((m) => m.type === "remote_claimed").length;
  remote.claim(to, key, challenge);
  await first.decide("once");
  remote.claim(from, key, challenge);
  remote.claim(to, key, random());
  assert.equal(claims(), 0);
  assert(remote.allows(from, to));
  remote.claim(to, key, challenge);
  remote.claim(to, key, challenge);
  assert.equal(claims(), 1);
  assert(!remote.allows(from, to));
  const second = await prepare();
  await second.decide("thread");
  assert(remote.allows(from, to));
  await remote.decide(issuer, { type: "revoke_remote", grant: remote.snapshot().grants[0].id });
  remote.claim(to, second.ticket.request.request_id, second.ticket.challenge);
  assert.equal(claims(), 0);
});
