// A job never survives its two control sockets. Only explicit thread grants
// survive a restart. The Hub never accepts a command, prompt or result.
import type {
  ClientToHub, HubToClient, HubToDaemon, RemoteGrant, RemoteRequest, RemoteScope, RemoteTicket, Registration, Session,
} from "../../app/src/proto";
import { binding } from "../../app/src/lib/remote";
import type { Catalog } from "./catalog";
import { digest, random, type Vault } from "./vault";

type Grant = { issuer: string; directory: string | null; remote: RemoteGrant };
type Job = {
  ticket: RemoteTicket;
  scope: RemoteScope | null;
  grant?: Grant;
  issuer?: string;
  claimed?: boolean;
  expires: number;
  timer?: ReturnType<typeof setTimeout>;
};
type Decision = Extract<ClientToHub, { type: "decide_remote" | "stop_remote" | "revoke_remote" }>;
const id = (s: string) => typeof s === "string" && /^[0-9a-f]{32}$/.test(s);
const hash = (s: string) => typeof s === "string" && /^[0-9a-f]{64}$/.test(s);

type Named = { id: string; name: string };
const selectors = new WeakMap<Named, { name: string; hashes: Promise<string[]> }>();

async function matchesSelector(row: Named, selector: string) {
  let cached = selectors.get(row);
  if (!cached || cached.name !== row.name) {
    cached = { name: row.name, hashes: Promise.all([digest(row.id), digest(row.name)]) };
    selectors.set(row, cached);
  }
  return (await cached.hashes).includes(selector);
}

async function resolve<T extends Named>(values: T[], selector: string | null,
  fallback: (value: T) => boolean, label: string) {
  const rows = selector ? await Promise.all(values.map(async (row) =>
    await matchesSelector(row, selector) ? row : undefined)) : values.filter(fallback);
  const matches = rows.filter((v) => v !== undefined);
  if (matches.length > 1) throw new Error("Ambiguous " + label + ". Use its ID.");
  if (!matches.length) throw new Error("No matching " + label + " on the destination.");
  return matches[0];
}

export class Remote {
  private jobs = new Map<string, Job>();
  private grants = new Map<string, Grant>();

  constructor(private catalog: Catalog, private vault: Vault,
    private send: (machine: string, message: HubToDaemon) => void,
    private broadcast: (message: HubToClient) => void) {}

  load(grant: Grant) {
    this.grants.set(grant.remote.id, grant);
  }

  snapshot(): HubToClient {
    return { type: "remote_grants", grants: [...this.grants.values()].map((g) => g.remote) };
  }

  private live({ source, from, to }: RemoteRequest) {
    const s = this.catalog.sessions.get(source.id);
    const machine = (key: string) => {
      const m = this.catalog.machines.get(key);
      return m?.online && m.endpoint && !m.endpoint.isolated;
    };
    return s && !s.archived && !s.needs_access && this.catalog.owner(s) === from &&
      s.run_id === source.run_id && (s.archive_revision ?? 0) === source.archive_seen &&
      from !== to && machine(from) && machine(to);
  }

  async prepare(machine: string, input: RemoteRequest) {
    const key = input?.request_id;
    if (!id(key) || this.jobs.has(key)) return;
    const fail = (reason: string) => this.send(machine, { type: "remote_closed", job: key, reason });
    if (this.jobs.size >= 64 || !input.source || input.from !== machine || !this.live(input) ||
        !id(input.turn) || !hash(input.digest) || !["exec", "projects", "create"].includes(input.kind) ||
        !(input.project === null || hash(input.project)) || !(input.preset === null || hash(input.preset)) ||
        input.kind === "create" && !input.project || input.kind !== "create" && input.preset !== null ||
        input.kind === "projects" && input.project !== null) return fail("Remote request unavailable.");
    const { from, to, kind, turn, digest, source } = input;
    const request = { request_id: key, from, to, kind, turn, digest, project: input.project, preset: input.preset,
      source: { id: source.id, run_id: source.run_id, archive_seen: source.archive_seen } };
    let project = null;
    let preset = null;
    try {
      if (kind !== "projects") {
        const projects = [...this.catalog.projects.values()].filter((p) => p.machine_id === to);
        const { id, name, cwd } = await resolve(projects, request.project, (p) => p.general, "project");
        project = { id, name, cwd };
      }
      if (kind === "create") {
        const presets = [...this.catalog.presets.values()].filter((p) => p.machine_id === to);
        const origin = this.catalog.sessions.get(source.id)!;
        const cli = this.catalog.presets.get(origin.preset_id)?.cli;
        const preferred = presets.find((p) => p.automatic && p.cli === cli) ??
          presets.find((p) => p.cli === cli) ?? presets[0];
        preset = await resolve(presets, request.preset, (p) => p === preferred, "preset");
      }
    } catch (e) {
      return fail(e instanceof Error ? e.message : "Invalid destination.");
    }
    if (!this.live(request)) return fail("Destination disconnected.");
    const ticket: RemoteTicket = { challenge: random(), directory: null, request, project,
      machine: this.catalog.machines.get(to)!.name,
      preset_id: preset?.id ?? null,
      preset: preset ? [preset.name, preset.cli, preset.model].filter(Boolean).join(" · ") : null };
    const job: Job = { ticket, expires: Date.now() + 900_000, scope: null };
    this.jobs.set(key, job);
    if (project) {
      job.timer = setTimeout(() => this.close(key, "Directory check timed out."), 15_000);
      this.send(to, { type: "inspect_remote", job: key, challenge: ticket.challenge, project });
    } else this.offer(job);
  }

  async inspected(to: string, key: string, challenge: string, directory: string | null) {
    const job = this.jobs.get(key);
    if (!job || job.ticket.request.to !== to || job.ticket.challenge !== challenge ||
        !job.ticket.project || job.ticket.directory || !this.live(job.ticket.request)) return;
    if (!directory || !hash(directory)) return this.close(key, "Destination directory unavailable.");
    clearTimeout(job.timer ?? null);
    job.ticket.directory = directory;
    // Retire grants even if the old directory is later put back at this path.
    const replaced = [...this.grants.values()].filter((g) =>
      g.remote.project?.id === job.ticket.project!.id && g.directory !== directory);
    if (replaced.length) await this.withdraw(replaced);
    if (this.jobs.get(key) === job) this.offer(job);
  }

  private matching(ticket: RemoteTicket) {
    const { project, request: { from, to, kind, source, turn } } = ticket;
    return [...this.grants.values()].find(({ remote: g, directory }) =>
      directory === ticket.directory &&
      g.from === from && g.to === to && g.source.id === source.id && g.source.run_id === source.run_id &&
      g.source.archive_seen === source.archive_seen && g.kind === kind && (!g.turn || g.turn === turn) &&
      g.project?.id === project?.id && g.project?.cwd === project?.cwd);
  }

  private offer(job: Job) {
    const { ticket } = job;
    const { from, to, request_id: key } = ticket.request;
    if (ticket.request.kind !== "exec") return this.activate(job, from, "once");
    const grant = this.matching(ticket);
    if (grant) this.activate(job, grant.issuer, grant.remote.turn ? "turn" : "thread", grant);
    else {
      job.timer = setTimeout(() => this.close(key, "Request expired."), 900_000);
      this.send(from, { type: "remote_route", ticket, scope: null, peer: this.catalog.machines.get(to)!.endpoint! });
    }
  }

  private checkPending(job: Job) {
    const { request } = job.ticket;
    if (job.scope || this.jobs.get(request.request_id) !== job || !this.live(request) || job.expires <= Date.now()) {
      throw new Error("expired request");
    }
  }

  private activate(job: Job, issuer: string, scope: RemoteScope, grant?: Grant) {
    this.checkPending(job);
    const { ticket } = job;
    const { request_id, from, to } = ticket.request;
    Object.assign(job, { issuer, scope, grant, expires: Date.now() + 360_000 });
    clearTimeout(job.timer ?? null);
    job.timer = setTimeout(() => this.close(request_id, "Request timed out."), 360_000);
    for (const [a, b] of [[to, from], [from, to]]) {
      this.send(a, { type: "remote_route", ticket, scope, peer: this.catalog.machines.get(b)!.endpoint! });
    }
  }

  async decide(issuer: string, m: Decision) {
    if (m.type === "revoke_remote") {
      const grant = this.grants.get(m.grant);
      if (grant) await this.withdraw([grant]);
      return;
    }
    const job = this.jobs.get(m.job);
    if (!job) throw new Error("expired request");
    if (m.type === "stop_remote") {
      if (job.ticket.challenge !== m.challenge) throw new Error("changed request");
      return this.close(m.job, "Cancelled.");
    }
    const { request, project } = job.ticket;
    const { scope } = m;
    this.checkPending(job);
    if (project && !job.ticket.directory || m.digest !== await digest(binding(job.ticket))) {
      throw new Error("changed request");
    }
    this.checkPending(job);
    if (scope === null) return this.close(m.job, "Declined.");
    if (scope === "once") return this.activate(job, issuer, scope);
    if (request.kind === "create" || (scope !== "turn" && scope !== "thread") ||
        this.matching(job.ticket) || this.grants.size >= 128) {
      throw new Error("invalid scope");
    }
    const { from, to, source, kind, turn } = request;
    const grant = { issuer, directory: job.ticket.directory,
      remote: { id: "remote-" + random(), from, to, source, kind, project, turn: scope === "turn" ? turn : null } };
    if (scope === "thread") {
      await this.vault.write(new Map([[grant.remote.id, grant]]), () => this.checkPending(job));
    }
    this.load(grant);
    this.broadcast(this.snapshot());
    this.activate(job, issuer, scope, grant);
  }

  private close(key: string, reason: string) {
    const job = this.jobs.get(key);
    if (!job) return;
    this.jobs.delete(key);
    clearTimeout(job.timer ?? null);
    const { from, to } = job.ticket.request;
    for (const machine of [from, to]) this.send(machine, { type: "remote_closed", job: key, reason });
  }

  private async withdraw(grants: Grant[]) {
    const writes = new Map<string, unknown>();
    for (const { remote } of grants) if (!remote.turn) writes.set(remote.id, undefined);
    if (writes.size) await this.vault.write(writes);
    this.remove(grants);
  }

  private remove(grants: Grant[]) {
    if (!grants.length) return;
    for (const grant of grants) this.grants.delete(grant.remote.id);
    for (const [key, job] of this.jobs) {
      if (job.grant && !this.grants.has(job.grant.remote.id)) this.close(key, "Access revoked.");
    }
    this.broadcast(this.snapshot());
  }

  // Only the source may release its job. Never replay a lost command.
  finish(from: string, key: string) {
    if (this.jobs.get(key)?.ticket.request.from === from) this.close(key, "Finished.");
  }

  end(from: string, turn?: string) {
    for (const [key, { ticket: { request: r } }] of this.jobs) {
      if (r.from === from && (!turn || turn === r.turn) || !turn && r.to === from) this.close(key, "Connection ended.");
    }
    this.remove([...this.grants.values()].filter(({ remote: g }) =>
      g.turn && g.from === from && (!turn || g.turn === turn)));
  }

  // Collect durable withdrawals alongside the catalog edit. Publish after commit.
  retire(writes: Map<string, unknown>, threads: Set<string>, isolated: Set<string>, device?: string) {
    const invalid = (r: RemoteRequest | RemoteGrant, project?: string, issuer?: string, preset?: string | null) =>
      !!device && [r.from, r.to, issuer].includes(device) || isolated.has(r.from) || isolated.has(r.to) ||
      threads.has(r.source.id) || !!project && writes.has(project) || !!preset && writes.has(preset);
    const grants = [...this.grants.values()].filter(({ remote, issuer }) =>
      invalid(remote, remote.project?.id, issuer));
    const jobs = [...this.jobs].filter(([, { ticket: t, issuer }]) =>
      invalid(t.request, t.project?.id, issuer, t.preset_id));
    for (const { remote } of grants) if (!remote.turn) writes.set(remote.id, undefined);
    return () => {
      this.remove(grants);
      for (const [key] of jobs) this.close(key, "Access revoked.");
    };
  }

  allows(from: string, to: string) {
    for (const { ticket: { request: r }, scope, expires, claimed } of this.jobs.values()) {
      if (scope && !claimed && r.from === from && r.to === to && expires > Date.now() && this.live(r)) return true;
    }
    return false;
  }

  // A relay upgrade can precede revocation. Serialize the final decision
  // with the catalog after the target has authenticated the actual packet.
  claim(to: string, key: string, challenge: string) {
    const job = this.jobs.get(key);
    if (!job?.scope || job.claimed || job.ticket.request.to !== to || job.ticket.challenge !== challenge ||
        job.expires <= Date.now() || !this.live(job.ticket.request)) return;
    job.claimed = true;
    this.send(to, { type: "remote_claimed", job: key, challenge });
  }

  register(to: string, registration: Registration): Session {
    const { id, source, run_id, archive_seen, project_id, cwd, worktree, fork, remote } = registration;
    const job = this.jobs.get(id);
    const t = job?.ticket;
    if (!job?.claimed || job.scope !== "once" || !t?.project || !t.preset_id || t.request.kind !== "create" ||
        remote !== t.challenge || t.request.to !== to || job.expires <= Date.now() || !this.live(t.request) ||
        t.request.source.id !== source || t.request.source.run_id !== run_id ||
        t.request.source.archive_seen !== archive_seen || t.project.id !== project_id || t.project.cwd !== cwd ||
        fork !== false || worktree !== null || registration.retire !== false) throw new Error("expired approval");
    const { session } = this.catalog.start({ type: "create_session", request_id: id,
      project_id: t.project.id, preset_id: t.preset_id, model: this.catalog.presets.get(t.preset_id)!.model,
      reuse: null, worktree: null }, id);
    return { ...session, id, run_id: id, unread: true };
  }
}
