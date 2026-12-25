// Routes exist only for the lifetime of one active operation on two live sockets.
import type { HubToDaemon, RemoteRequest, RemoteTicket, Registration, Session } from "../../app/src/proto";
import type { Catalog } from "./catalog";
import { digest, random } from "./vault";

type Job = {
  ticket: RemoteTicket;
  active?: boolean;
  claimed?: boolean;
  expires: number;
  timer?: ReturnType<typeof setTimeout>;
};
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

async function resolve<T extends Named>(values: T[], selector: string, label: string) {
  const rows = await Promise.all(values.map(async (row) =>
    await matchesSelector(row, selector) ? row : undefined));
  const matches = rows.filter((v) => v !== undefined);
  if (matches.length > 1) throw new Error("Ambiguous " + label + ". Use its ID.");
  if (!matches.length) throw new Error("No matching " + label + " on the destination.");
  return matches[0];
}

export class Remote {
  private jobs = new Map<string, Job>();

  constructor(private catalog: Catalog, private send: (machine: string, message: HubToDaemon) => void) {}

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
        input.kind !== "create" && input.preset !== null ||
        input.kind === "projects" && input.project !== null) return fail("Remote request unavailable.");
    const { from, to, kind, turn, digest, source } = input;
    const request = { request_id: key, from, to, kind, turn, digest, project: input.project, preset: input.preset,
      source: { id: source.id, run_id: source.run_id, archive_seen: source.archive_seen } };
    let project = null;
    let preset = null;
    try {
      if (kind !== "projects") {
        if (!request.project) return fail("Specify a destination project with --project.");
        const projects = [...this.catalog.projects.values()].filter((p) => p.machine_id === to);
        const { id, name, cwd } = await resolve(projects, request.project, "project");
        project = { id, name, cwd };
      }
      if (kind === "create") {
        const clis = this.catalog.machines.get(to)!.clis;
        const presets = [...this.catalog.presets.values()]
          .filter((p) => p.machine_id === to && !p.env_id && clis.includes(p.cli))
          .map((p) => ({ id: p.id, name: p.cli }));
        const origin = this.catalog.sessions.get(source.id)!;
        const cli = this.catalog.presets.get(origin.preset_id)?.cli;
        preset = request.preset ? await resolve(presets, request.preset, "harness")
          : presets.find((p) => p.name === cli) ?? presets[0];
        if (!preset) return fail("No matching harness on the destination.");
      }
    } catch (e) {
      return fail(e instanceof Error ? e.message : "Invalid destination.");
    }
    if (!this.live(request)) return fail("Destination disconnected.");
    const ticket: RemoteTicket = { challenge: random(), directory: null, request, project,
      machine: this.catalog.machines.get(to)!.name,
      preset_id: preset?.id ?? null,
      preset: preset?.name ?? null };
    const job: Job = { ticket, expires: Date.now() + 15_000 };
    this.jobs.set(key, job);
    if (project) {
      job.timer = setTimeout(() => this.close(key, "Directory check timed out."), 15_000);
      this.send(to, { type: "inspect_remote", job: key, challenge: ticket.challenge, project });
    } else this.activate(job);
  }

  inspected(to: string, key: string, challenge: string, directory: string | null) {
    const job = this.jobs.get(key);
    if (!job || job.ticket.request.to !== to || job.ticket.challenge !== challenge ||
        !job.ticket.project || job.ticket.directory || !this.live(job.ticket.request)) return;
    if (!directory || !hash(directory)) return this.close(key, "Destination directory unavailable.");
    clearTimeout(job.timer ?? null);
    job.ticket.directory = directory;
    this.activate(job);
  }

  private activate(job: Job) {
    const { ticket } = job;
    const { request_id, from, to } = ticket.request;
    if (job.expires <= Date.now()) return this.close(request_id, "Directory check timed out.");
    job.active = true;
    job.expires = Date.now() + 360_000;
    job.timer = setTimeout(() => this.close(request_id, "Request timed out."), 360_000);
    for (const [a, b] of [[to, from], [from, to]]) {
      this.send(a, { type: "remote_route", ticket, scope: "once", peer: this.catalog.machines.get(b)!.endpoint! });
    }
  }

  stop(key: string, challenge: string) {
    const job = this.jobs.get(key);
    if (!job || job.ticket.challenge !== challenge) return false;
    this.close(key, "Cancelled.");
    return true;
  }

  private close(key: string, reason: string) {
    const job = this.jobs.get(key);
    if (!job) return;
    this.jobs.delete(key);
    clearTimeout(job.timer ?? null);
    const { from, to } = job.ticket.request;
    for (const machine of [from, to]) this.send(machine, { type: "remote_closed", job: key, reason });
  }

  // Only the source may release its job. Never replay a lost command.
  finish(from: string, key: string) {
    if (this.jobs.get(key)?.ticket.request.from === from) this.close(key, "Finished.");
  }

  end(from: string, turn?: string) {
    for (const [key, { ticket: { request: r } }] of this.jobs) {
      if (r.from === from && (!turn || turn === r.turn) || !turn && r.to === from) this.close(key, "Connection ended.");
    }
  }

  // Invalidate live routes only after the catalog edit commits.
  retire(writes: Map<string, unknown>, threads: Set<string>, isolated: Set<string>, device?: string) {
    const jobs = [...this.jobs].filter(([, { ticket: { request: r, project, preset_id } }]) =>
      device === r.from || device === r.to || isolated.has(r.from) || isolated.has(r.to) ||
      threads.has(r.source.id) || project && writes.has(project.id) || preset_id && writes.has(preset_id));
    return () => {
      for (const [key, job] of jobs) if (this.jobs.get(key) === job) this.close(key, "Access revoked.");
    };
  }

  allows(from: string, to: string) {
    for (const { ticket: { request: r }, active, expires, claimed } of this.jobs.values()) {
      if (active && !claimed && r.from === from && r.to === to && expires > Date.now() && this.live(r)) return true;
    }
    return false;
  }

  // A relay upgrade can precede revocation. Serialize the final decision
  // with the catalog after the target has authenticated the actual packet.
  claim(to: string, key: string, challenge: string) {
    const job = this.jobs.get(key);
    if (!job?.active || job.claimed || job.ticket.request.to !== to || job.ticket.challenge !== challenge ||
        job.expires <= Date.now() || !this.live(job.ticket.request)) return;
    job.claimed = true;
    this.send(to, { type: "remote_claimed", job: key, challenge });
  }

  register(to: string, registration: Registration): Session {
    const { id, source, run_id, archive_seen, project_id, cwd, worktree, remote } = registration;
    const job = this.jobs.get(id);
    const t = job?.ticket;
    if (!job?.claimed || !t?.project || !t.preset_id || t.request.kind !== "create" ||
        remote !== t.challenge || t.request.to !== to || job.expires <= Date.now() || !this.live(t.request) ||
        t.request.source.id !== source || t.request.source.run_id !== run_id ||
        t.request.source.archive_seen !== archive_seen || t.project.id !== project_id || t.project.cwd !== cwd ||
        worktree !== null || registration.retire !== false) throw new Error("expired route");
    const selected = this.catalog.selection(to, registration.selection);
    if (selected.preset_id !== t.preset_id) throw new Error("harness changed");
    const { session } = this.catalog.start({ type: "create_session", request_id: id,
      project_id: t.project.id, ...selected, effort: selected.effort ?? undefined, reuse: null, worktree: null }, id);
    return { ...session, id, run_id: id, unread: true };
  }
}
