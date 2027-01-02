import type {
  Preset, ClientToHub, DaemonToHub, HubToClient, HubToDaemon, Machine, Project, Session, SessionSpec, SpaceIndex,
  LocationRequest, ThreadRevision, ThreadSelection,
} from "../../app/src/proto";
import { pinOrders, updatePins } from "../../app/src/lib/directory";
import { checkoutKey } from "../../app/src/lib/paths";
import { AVATARS, EFFORTS } from "../../app/src/proto/constants";
import { digest, random, type Vault } from "./vault";
import { Remote } from "./remote";
import { References, type Grant, type RouteChanges } from "./references";

type RecordOf = Machine | Project | Preset | Session;
type Start = Extract<ClientToHub, { type: "create_session" | "fork_session" | "import_session" | "continue_session" }>;
export type Preparation = Extract<HubToDaemon, { type: "prepare_run" | "make_worktree" | "copy_session" | "import_session" }>;
export type Hello = Extract<DaemonToHub, { type: "hello" }> & { room: string };
const now = () => Math.floor(Date.now() / 1000);
const active = (s: Session) => s.background || s.state === "running" || s.state === "needs_input";
function canPurge(machine: Machine) {
  return !machine.guarded_cleanup || machine.worktree_discovery === true;
}

export function retired(machine: Machine, id: string) {
  return machine.purged.includes(id) || !!machine.rejected?.includes(id);
}

function check(ok: unknown, reason = "invalid settings"): asserts ok {
  if (!ok) throw new Error(reason);
}
function checkOrder(expected: Set<string>, ids: string[]) {
  check(Array.isArray(ids) && expected.size === ids.length && ids.every((id) => expected.delete(id)),
    "the list changed");
}
function field(value: string, max = 512): string {
  check(typeof value === "string" && value.length <= max && !value.includes("\0"));
  return value;
}
function key(value: string) {
  check(typeof value === "string" && /^[a-f0-9]{32}$/.test(value));
  return value;
}

/** Only committed changes enter the in-memory index. Persistent records
 *  exclude online status and use one authenticated ciphertext per entity. */
export class Catalog {
  machines = new Map<string, Machine>();
  projects = new Map<string, Project>();
  presets = new Map<string, Preset>();
  sessions = new Map<string, Session>();
  private archiveRevision = 0;
  private providers = new Map<string, Set<string>>();

  // Serialize withdrawal with registration, including operations that have
  // reserved a destination but have not yet committed a thread.
  async providerIndex(machine: string, ids: string[], removing: string | null, pending: Iterable<Session>) {
    check(this.machines.get(machine)?.endpoint && Array.isArray(ids));
    const next = new Set(ids.map(key));
    if (removing !== null) {
      check(!next.has(key(removing)));
      for (const rows of [this.sessions.values(), pending]) {
        for (const s of rows) if (s.provider_id === removing && this.owner(s) === machine) return false;
      }
    }
    const previous = this.providers.get(machine);
    if (next.size !== (previous?.size ?? 0) || ids.some((id) => !previous?.has(id))) {
      const owner = this.machines.get(machine)!;
      const choices = owner.thread_defaults?.filter((c) => !c.provider_id || next.has(c.provider_id));
      const changed = choices?.length !== owner.thread_defaults?.length ? [{ ...owner, thread_defaults: choices }] : [];
      const writes = this.records(changed);
      writes.set("providers-" + machine, next.size ? [...next] : undefined);
      await this.vault.write(writes);
      this.providers.set(machine, next);
      this.apply(changed, true);
    }
    return true;
  }

  private provider(machine: string, id?: string) {
    if (id === undefined) return;
    check(this.providers.get(machine)?.has(key(id)), "provider unavailable");
    return id;
  }

  // Survives restore and a missed snapshot. Several threads can enter
  // the archive in the same millisecond, including during an import.
  private nextArchive() {
    this.archiveRevision = Math.max(Date.now(), this.archiveRevision + 1);
    return this.archiveRevision;
  }

  readonly references: References;
  readonly remote: Remote;

  constructor(private vault: Vault, private emit: (m: HubToClient) => void, notify: (changes: RouteChanges) => void,
    send: (id: string, message: HubToDaemon) => void) {
    this.remote = new Remote(this, send);
    this.references = new References(notify);
  }

  link(issuer: string, request: Extract<ClientToHub, { type: "link_threads" }>) {
    return this.references.add(this.vault, issuer, request.links, this.machines, (revision, machine, readOnly) => {
      const session = this.observed(revision);
      return (!!readOnly || !session.archived) && !session.needs_access && this.owner(session) === machine;
    });
  }

  private add(record: RecordOf, announce: boolean) {
    if ("preset_id" in record) {
      this.archiveRevision = Math.max(this.archiveRevision, record.archive_revision ?? 0);
      this.sessions.set(record.id, record);
      if (announce) this.emit({ type: "session_changed", session: record });
    } else if ("cli" in record) {
      this.presets.set(record.id, record);
      if (announce) this.emit({ type: "preset_changed", preset: record });
    } else if ("machine_id" in record) {
      this.projects.set(record.id, record);
      if (announce) this.emit({ type: "project_changed", project: record });
    } else {
      this.machines.set(record.id, record);
      if (announce) this.emit({ type: "machine_changed", machine: record });
    }
  }

  // Order is a preference, never a source of membership. Keep unlisted
  // machines at the end and use the latest rows, including live presence.
  private orderMachines(ids: string[]) {
    const ordered = new Map<string, Machine>();
    for (const id of ids) {
      const machine = this.machines.get(id);
      if (machine) ordered.set(id, machine);
    }
    for (const [id, machine] of this.machines) ordered.set(id, machine);
    this.machines = ordered;
  }

  async load() {
    for await (const row of this.vault.entries<RecordOf | Grant>()) {
      if ("issuer" in row) {
        this.references.load(row);
        continue;
      }
      key(row.id);
      if ("preset_id" in row) {
        key(row.preset_id);
        key(row.project_id);
        key(row.run_id);
        if (row.archived !== null) key(row.archived);
        check(typeof row.needs_access === "boolean");
      } else if ("machine_id" in row) {
        key(row.machine_id);
        if ("cli" in row) {
          check(Object.hasOwn(EFFORTS, row.cli));
          check(!("native_auth" in row || "provider_id" in row), "unsupported preset layout");
        } else {
          check(typeof row.name === "string" && typeof row.cwd === "string");
          if ("general" in row) {
            check(typeof row.general === "boolean");
            delete row.general;
          }
        }
      } else {
        check(row.online === false && Array.isArray(row.purged) && Array.isArray(row.project_order));
        if (row.rejected !== undefined) check(Array.isArray(row.rejected) && row.rejected.every(key));
        if (row.pin_order === undefined) row.pin_order = [];
        check(Array.isArray(row.pin_order));
        const ranks = row.pin_ranks;
        if (ranks !== undefined) {
          check(Array.isArray(ranks) &&
            ranks.every((rank, i) => Number.isSafeInteger(rank) && rank > 0 && (!i || rank < ranks[i - 1])));
          // A rolled-back Worker may shorten pin_order without updating the ranks.
          if (ranks.length > row.pin_order.length) row.pin_ranks = ranks.slice(0, row.pin_order.length);
        }
        if (row.endpoint) check(typeof row.endpoint.isolated === "boolean");
      }
      this.add(row, false);
    }
    for (const [id, machine] of this.machines) {
      const ids = await this.vault.read<string[]>("providers-" + id);
      // A previous Worker may have removed a provider or restored the machine.
      machine.thread_defaults = machine.thread_defaults?.filter((c) =>
        this.presets.get(c.preset_id)?.machine_id === id && (!c.provider_id || ids?.includes(c.provider_id))) ?? [];
      if (ids) this.providers.set(id, new Set(ids));
    }
    const order = await this.vault.read<string[]>("machine_order");
    if (order) this.orderMachines(order);
  }

  /** Preserve the index for recovery, never credentials or routes to a removed machine. */
  detach(id: string) {
    const routes: string[] = [];
    const changes: RecordOf[] = [];
    for (const machine of this.machines.values()) {
      if (machine.id === id && (machine.endpoint || machine.online || machine.via)) {
        changes.push({ ...machine, endpoint: undefined, online: false, via: null, thread_defaults: [] });
      } else if (machine.via === id) {
        routes.push(machine.id);
        changes.push({ ...machine, via: null });
      }
    }
    for (const session of this.sessions.values()) {
      if (active(session) && this.owner(session) === id) {
        changes.push({ ...session, state: "error", background: undefined, updated_at: now(), unread: true, notice: random(), notice_seq: undefined, question_seq: undefined });
      }
    }
    const writes = this.records(changes);
    if (this.providers.has(id)) writes.set("providers-" + id, undefined);
    const retire = this.references.retire(writes, new Set(), new Set(), id);
    const close = this.remote.retire(writes, new Set(), new Set(), id);
    return { routes, writes, apply: () => { close(); retire(); this.providers.delete(id); this.apply(changes, true); } };
  }

  // A socket can close while the durable write is in flight. Never replay
  // the online flag captured when a settings change began.
  private apply(rows: RecordOf[], announce: boolean) {
    for (const row of rows) {
      if ("online" in row) row.online = !!row.endpoint && !!this.machines.get(row.id)?.online;
      this.add(row, announce);
    }
  }

  private records(rows: RecordOf[]) {
    const writes = new Map<string, unknown>();
    for (const row of rows) {
      // Previous Workers require this boolean on disk during rollback.
      const project = "machine_id" in row && !("cli" in row) && !("preset_id" in row);
      writes.set(row.id, "online" in row ? { ...row, online: false } : project ? { ...row, general: false } : row);
    }
    return writes;
  }

  async commit(rows: RecordOf[], remove: string[] = [], retire?: string) {
    const writes = this.records(rows);
    for (const id of remove) writes.set(id, undefined);
    if (retire) {
      writes.set(retire, undefined);
      writes.set("providers-" + retire, undefined);
    }
    const threads = new Set(remove);
    const archives = new Map<string, ThreadRevision>();
    const isolated = new Set<string>();
    const added: string[] = [];
    for (const row of rows) {
      if ("preset_id" in row) {
        const before = this.sessions.get(row.id);
        if (before && !before.archived && row.archived && !row.needs_access && before.run_id === row.run_id &&
            row.archive_revision && row.archive_revision > (before.archive_revision ?? 0)) {
          archives.set(row.id, { id: row.id, run_id: row.run_id, archive_seen: row.archive_revision });
        }
        if (before && (before.run_id !== row.run_id || before.archived !== row.archived || row.needs_access ||
            row.archive_revision !== before.archive_revision)) threads.add(row.id);
      } else if ("online" in row) {
        if (row.endpoint?.isolated && !this.machines.get(row.id)?.endpoint?.isolated) isolated.add(row.id);
        if (!this.machines.has(row.id)) added.push(row.id);
      }
    }
    if (added.length || retire) {
      writes.set("machine_order", [...this.machines.keys(), ...added].filter((id) => id !== retire));
    }
    const revoke = this.references.retire(writes, threads, isolated, retire, archives);
    const close = this.remote.retire(writes, threads, isolated, retire);
    await this.vault.write(writes);
    close();
    revoke();
    this.apply(rows, !retire);
    if (retire) {
      this.machines.delete(retire);
      this.providers.delete(retire);
      this.emit(this.snapshot());
    }
    for (const id of remove) {
      if (this.sessions.delete(id)) this.emit({ type: "session_deleted", id });
      if (this.projects.delete(id)) this.emit({ type: "project_deleted", id });
      if (this.presets.delete(id)) this.emit({ type: "preset_deleted", id });
    }
  }

  snapshot(): HubToClient {
    return { type: "snapshot",
      features: ["agy_effort", "unread_marks", "global_pins", "worktree_discovery", "game_progress",
        "paper_games", "pass_play"],
      machines: [...this.machines.values()], presets: [...this.presets.values()],
      projects: [...this.projects.values()], sessions: [...this.sessions.values()] };
  }

  async register(id: string, public_key: string, hello: Hello, initiallyIsolated = false) {
    const old = this.machines.get(id);
    check(hello.machine_id === id && hello.room === key(hello.room) && Array.isArray(hello.clis));
    check(![...this.machines.values()].some((m) => m.id !== id && m.endpoint?.room === hello.room));
    const clis = [...new Set(hello.clis)].filter((cli) => Object.hasOwn(EFFORTS, cli));
    const defaults: RecordOf[] = [];
    for (const cli of clis) {
      if ([...this.presets.values()].some((p) => p.machine_id === id && p.cli === cli && !p.env_id)) continue;
      defaults.push({ id: random(), machine_id: id, cli, created_at: now() });
    }
    await this.commit([{ id, endpoint: { room: hello.room, public_key, isolated: old?.endpoint?.isolated ?? initiallyIsolated },
      name: old?.named ? old.name : field(hello.name), named: !!old?.named, os: field(hello.os, 80),
      worktree_discovery: hello.worktree_discovery === true || undefined,
      clis, version: field(hello.version, 80), online: false, project_order: old?.project_order ?? [],
      thread_defaults: old?.thread_defaults ?? [], guarded_cleanup: old?.guarded_cleanup, rejected: old?.rejected,
      pin_order: old?.pin_order ?? [], pin_ranks: old?.pin_ranks, purged: old?.purged ?? [], via: old?.via ?? null },
      ...defaults]);
  }

  online(id: string, online: boolean, emit = true) {
    const machine = this.machines.get(id);
    if (machine && machine.online !== online) this.add({ ...machine, online }, emit);
  }

  owner(s: Session) {
    return this.presets.get(s.preset_id)?.machine_id;
  }

  private spec(session: Session): SessionSpec {
    const { id, preset_id, model, run_id, project_id, needs_access, cwd, effort, worktree } = session;
    return { id, preset_id, run_id, project_id, title: session.named ? session.title : "", root: this.projects.get(project_id)!.cwd,
      context_limit: session.context_limit, provider_id: session.provider_id,
      needs_access, cwd, effort, model, worktree, archived: !!session.archived, archive_revision: session.archive_revision ?? 0 };
  }

  config(machine: Machine, preparing: string[], reserved_worktrees: [string, string][] = []): HubToDaemon {
    const presets = [...this.presets.values()].filter((preset) => preset.machine_id === machine.id);
    const sessions = [...this.sessions.values()].filter((one) => this.owner(one) === machine.id)
      .map((s) => this.spec(s));
    const projects = [...this.projects.values()].filter((p) => p.machine_id === machine.id)
      .map(({ id, name, cwd }) => ({ id, name, cwd }));
    const purged = canPurge(machine) ? machine.purged : [];
    return { type: "config", preparing, reserved_worktrees, purged: purged.concat(machine.rejected ?? []),
      presets, sessions, projects,
      thread_defaults: machine.thread_defaults,
      project_registration: true, thread_deletion: true, thread_switch: true, via: !!machine.via };
  }

  async isolate(id: string, isolated: boolean) {
    const machine = this.machines.get(id);
    check(machine?.endpoint && typeof isolated === "boolean");
    const changes = [{ ...machine, endpoint: { ...machine.endpoint, isolated }, via: isolated ? null : machine.via }];
    if (isolated) {
      for (const other of this.machines.values()) {
        if (other.via === id && other.endpoint) changes.push({ ...other, endpoint: other.endpoint, via: null });
      }
    }
    const routes = changes.filter((row) => this.machines.get(row.id)?.via !== row.via).map((row) => row.id);
    await this.commit(changes);
    return routes;
  }

  marks(s: Session) {
    const archive = s.archive_revision ?? 0;
    return s.events?.run === s.run_id && s.events.archive === archive ? s.events :
      { run: s.run_id, archive, complete: 0, failed: 0, stopped: 0, input: 0 };
  }

  async status(machine: string, message: Extract<DaemonToHub, { type: "session_status" }>) {
    const session = this.sessions.get(message.id);
    if (!session || session.archived || this.owner(session) !== machine) return;
    const state = message.state;
    const background = message.background === true || undefined;
    check(["idle", "running", "needs_input", "error"].includes(state));
    const through = message.through;
    const question = message.question_seq ?? undefined;
    check(question === undefined || (Number.isSafeInteger(question) && question > 0));
    const asked = question !== undefined && question !== session.question_seq;
    const resolved = question === undefined && session.question_seq !== undefined;
    check(through === null ? state === "idle" : Number.isSafeInteger(through) && through >= 0);
    const marks = message.events;
    let events = session.events;
    if (marks && marks.run === session.run_id && marks.archive === (session.archive_revision ?? 0)) {
      const before = this.marks(session);
      // Replay may arrive after a newer turn started, or after restart
      // without an open session. Only the owning revision can advance.
      for (const kind of ["complete", "failed", "stopped", "input"] as const) {
        const seq = marks[kind];
        check(Number.isSafeInteger(seq) && seq >= 0);
        if (seq > before[kind]) {
          if (events === session.events) events = { ...before };
          events![kind] = seq;
        }
      }
    }
    // A rewind can remove a completion while leaving the session idle.
    // An unopened session on a restarted daemon has no cursor to compare.
    if (state === "idle" && through !== null && session.notice_seq !== undefined && through < session.notice_seq) {
      await this.commit([{ ...session, events, state, background, unread: false, notice: undefined, notice_seq: undefined,
        question_seq: undefined }]);
      if (events !== session.events) return events;
      return;
    }
    // A background approval resolving does not finish the work. The last
    // child can finish without changing the parent's idle state.
    const finished = state === "idle" && !background && through !== null &&
      (session.state === "running" || session.state === "needs_input" || session.background === true);
    if (events === session.events && !finished && !asked && !resolved && (session.state === state || (through === null && session.state === "error"))) {
      // A repeated launch failure can append a new error without going
      // through running. A reconnect at the same cursor is still a replay.
      if (state !== "error" || through === null || through <= (session.notice_seq ?? -1)) {
        if (session.background !== background) await this.commit([{ ...session, background }]);
        return;
      }
      if (session.notice_seq === undefined) {
        await this.commit([{ ...session, background, notice_seq: through }]);
        return;
      }
    }
    // Answering the newest form can uncover an older one. Keep its
    // question mark without announcing the same request a second time.
    const notify = asked && question > (session.question_seq ?? 0) || state === "error" ||
      finished && question === undefined;
    await this.commit([{ ...session, events, state, background, question_seq: question, updated_at: now(),
      unread: notify || !resolved && session.unread,
      notice: notify ? random() : resolved ? undefined : session.notice,
      notice_seq: finished || state === "error" ? through ?? undefined : resolved || asked ? undefined : session.notice_seq }]);
    if (notify) this.emit({ type: "notify", session_id: session.id, title: session.title || "Weft", state });
    if (events !== session.events) return events;
  }

  private observed({ id, run_id, archive_seen }: ThreadRevision) {
    const session = this.sessions.get(key(id));
    check(session && session.run_id === key(run_id) && archive_seen === (session.archive_revision ?? 0), "thread changed");
    return session;
  }

  archiveTarget(m: Extract<ClientToHub, { type: "archive_session" | "delete_archived" }>) {
    const session = m.type === "archive_session" ? this.observed(m) : this.sessions.get(key(m.id));
    const owner = session && this.owner(session);
    const machine = owner && this.machines.get(owner);
    check(session && machine);
    check(!active(session), "stop running sessions");
    if (m.type === "delete_archived") {
      check(session.archived === key(m.stamp));
      check(canPurge(machine), "update daemon");
    } else check(m.restore === session.archived);
    return { session, machine };
  }

  deletion(machine: string, m: Extract<DaemonToHub, { type: "delete_thread" }>) {
    const source = this.observed(m.source);
    check(source.id !== m.target.id && this.owner(source) === machine && !source.needs_access && !source.archived);
    const link = this.references.deletion(m.scope, machine, m.source, m.target);
    check(link && typeof m.purge === "boolean");
    const target = this.observed(link.target);
    check(this.owner(target) === link.to && !target.needs_access);
    const from = this.machines.get(machine), to = this.machines.get(link.to);
    check(from?.online && to?.online && from.endpoint && to.endpoint &&
      (from === to || !from.endpoint.isolated && !to.endpoint.isolated));
    const { request_id } = m;
    if (m.purge) {
      check(target.archived && !link.collaborate, "archive first");
      return { type: "delete_archived" as const, id: target.id, stamp: target.archived, request_id };
    }
    check(!target.archived && link.collaborate, "not active");
    return { type: "archive_session" as const, ...link.target, restore: null, request_id };
  }

  async registerProject(machine: string, m: Extract<DaemonToHub, { type: "register_project" }>) {
    const source = this.observed(m.source);
    check(this.owner(source) === machine && !source.needs_access && !source.archived);
    // A daemon can add a directory only. Ignore any client-only fields.
    const project = { id: null, machine_id: machine, name: m.name, cwd: m.cwd };
    await this.update({ type: "save_project", request_id: source.id, project });
  }

  private async commitSession(before: Session, next: Session) {
    if (before.pinned === next.pinned) return this.commit([next]);
    const owner = this.owner(before);
    const machine = owner && this.machines.get(owner);
    check(machine);
    const order = updatePins(machine, next.id, next.pinned, this.machines.values());
    await this.commit([{ ...machine, ...order }, next]);
  }

  async update(m: ClientToHub): Promise<string | undefined> {
    switch (m.type) {
      case "save_project": {
        const p = m.project;
        const old = p.id ? this.projects.get(p.id) : undefined;
        const machine_id = old?.machine_id ?? p.machine_id;
        const cwd = old?.cwd ?? field(p.cwd, 8192).trim();
        const machine = this.machines.get(machine_id);
        check(machine?.endpoint && cwd && (!p.id || old));
        const existing = [...this.projects.values()].filter((one) => one.machine_id === machine_id);
        if (!old && existing.some((one) => one.cwd === cwd)) return;
        const name = field(p.name).trim() || cwd.split(/[/\\]/).filter(Boolean).at(-1) || cwd;
        await this.commit([{ id: old?.id ?? random(), name, machine_id, cwd, created_at: old?.created_at ?? now() }]);
        // The daemon resolves CLI project names from its current configuration.
        return machine_id;
      }
      case "order_machines": {
        checkOrder(new Set(this.machines.keys()), m.ids);
        await this.vault.put("machine_order", m.ids);
        this.orderMachines(m.ids);
        this.emit({ type: "machines_ordered", ids: [...this.machines.keys()] });
        return;
      }
      case "order_all_pins": {
        const owners = new Map<string, string>();
        for (const session of this.sessions.values()) {
          if (!session.pinned || session.archived) continue;
          const owner = this.owner(session);
          check(owner && this.machines.has(owner));
          owners.set(session.id, owner);
        }
        checkOrder(new Set(owners.keys()), m.ids);
        const orders = pinOrders(m.ids, (id) => owners.get(id));
        check(orders);
        await this.commit(Array.from(orders, ([id, order]) => ({ ...this.machines.get(id)!, ...order })));
        return;
      }
      case "order_projects": case "order_pins": {
        const machine = this.machines.get(m.machine_id);
        check(machine);
        const pins = m.type === "order_pins";
        const ids = new Set<string>();
        if (pins) {
          for (const s of this.sessions.values()) {
            if (s.pinned && !s.archived && this.owner(s) === machine.id) ids.add(s.id);
          }
        } else {
          for (const p of this.projects.values()) if (p.machine_id === machine.id) ids.add(p.id);
        }
        checkOrder(ids, m.ids);
        await this.commit([{ ...machine, [pins ? "pin_order" : "project_order"]: m.ids }]);
        return;
      }
      case "rename_machine":
      case "route_machine": {
        const machine = this.machines.get(m.id);
        check(machine);
        if (m.type === "rename_machine") {
          await this.commit([{ ...machine, name: field(m.name), named: true }]);
          return;
        }
        if (m.via !== null) {
          const exit = this.machines.get(m.via);
          check(machine.endpoint && exit?.endpoint && exit.id !== m.id && !exit.via && !machine.endpoint?.isolated && !exit.endpoint?.isolated &&
            ![...this.machines.values()].some((one) => one.via === m.id), "unavailable exit");
        }
        await this.commit([{ ...machine, via: m.via }]);
        return machine.id;
      }
      case "remove_config": {
        const id = key(m.id);
        const project = this.projects.get(id);
        const machine = project && this.machines.get(project.machine_id);
        check(machine && project);
        check(![...this.sessions.values()].some((s) => s.project_id === id), "in use");
        await this.commit([{ ...machine, project_order: machine.project_order.filter((p) => p !== id) }], [id]);
        return machine.id;
      }
      case "archive_session": case "delete_archived": {
        const { session, machine } = this.archiveTarget(m);
        if (m.type === "delete_archived") {
          await this.commit([{ ...machine, purged: [...machine.purged, session.id] }], [session.id]);
        } else {
          await this.commitSession(session, { ...session, archived: m.restore ? null : random(), pinned: false,
            unread_mark: undefined,
            archive_revision: m.restore ? session.archive_revision : this.nextArchive() });
        }
        return machine.id;
      }
      case "set_context_limit": {
        const session = this.observed(m);
        check(!session.archived && (session.context_limit ?? null) === m.previous);
        check(m.limit === null || Number.isInteger(m.limit) && m.limit > 0 && m.limit <= 1_000_000);
        await this.commit([{ ...session, context_limit: m.limit ?? undefined }]);
        return this.owner(session);
      }
      case "toggle_unread_mark": {
        const session = this.observed(m);
        check(!session.archived);
        if ((session.unread_mark ?? null) !== m.previous) return;
        await this.commit([{ ...session, unread_mark: m.previous === null ? random() : undefined }]);
        return;
      }
      case "mark_read": case "tune_session": case "rename_session": case "pin_session": case "confirm_access": {
        const session = this.observed(m);
        check(!session.archived || m.type === "mark_read");
        const next = { ...session };
        if (m.type === "mark_read") {
          if (!session.unread || m.notice !== (session.notice ?? null)) return;
          next.unread = false;
          delete next.notice;
          if (session.state !== "error") delete next.notice_seq;
        }
        if (m.type === "confirm_access") next.needs_access = false;
        if (m.type === "rename_session") { next.title = field(m.title); next.named = true; }
        if (m.type === "pin_session") {
          check(typeof m.pinned === "boolean");
          next.pinned = m.pinned;
        }
        if (m.type === "tune_session") {
          const preset = this.presets.get(next.preset_id)!;
          const dynamic = preset.cli === "agy";
          check(m.effort === null ? dynamic : EFFORTS[preset.cli].includes(m.effort));
          next.effort = m.effort;
          await this.commitChoice(next, { tune: true });
          return preset.machine_id;
        }
        await this.commitSession(session, next);
        return m.type === "confirm_access" || m.type === "rename_session" ? this.owner(session) : undefined;
      }
      default: throw new Error("unsupported hub command");
    }
  }

  async restore(request: Extract<ClientToHub, { type: "import_project" | "restore_space" }>, commit: boolean) {
    const { space } = request;
    const machine = this.machines.get(key(space.machine_id));
    check(machine?.online && machine.endpoint);
    const projectOnly = request.type === "import_project";
    const threadOnly = space.thread_only === true;
    check(space.thread_only === undefined || (projectOnly && threadOnly));
    const replaces = !projectOnly ? request.replaces : undefined;
    if (projectOnly) {
      const source = this.machines.get(key(request.source));
      check(request.source !== machine.id);
      if (!commit) check(source?.online && source.endpoint && !source.endpoint.isolated && !machine.endpoint.isolated);
      check(space.projects.length === 1 && space.projects[0].cwd &&
        (commit || !space.presets.length) && !space.order.length && space.pin_order === undefined);
      const project = space.projects[0];
      if (threadOnly) {
        const existing = this.projects.get(project.id);
        check(existing?.machine_id === machine.id && existing.cwd === project.cwd &&
          space.sessions.length === 1 && space.sessions[0].worktree === null &&
          space.sessions[0].forked_from === null, "destination project changed");
      } else {
        check(![...this.projects.values()].some((p) => p.machine_id === machine.id && p.cwd === project.cwd));
      }
    } else {
      check(![...this.presets.values()].some((p) => p.machine_id === machine.id && p.env_id) &&
        ![...this.projects.values()].some((p) => p.machine_id === machine.id) &&
        ![...this.sessions.values()].some((s) => this.owner(s) === machine.id), "choose an empty machine");
    }
    // Moving a revoked identity must not drop a newer session, or claim
    // records belonging to any other machine. Check the entire set by kind.
    const previous = replaces === undefined ? undefined : this.machines.get(key(replaces));
    const owned = new Map<string, string>();
    if (replaces !== undefined) {
      check(previous && !previous.online && !previous.endpoint);
      for (const p of this.projects.values()) if (p.machine_id === replaces) owned.set(p.id, "project");
      for (const b of this.presets.values()) if (b.machine_id === replaces) owned.set(b.id, "preset");
      for (const s of this.sessions.values()) if (this.owner(s) === replaces) owned.set(s.id, "session");
    }
    const ids = new Set<string>();
    const id = (value: string, kind: string) => {
      check(!ids.has(value) && !this.machines.has(value));
      if (previous) check(owned.get(value) === kind);
      else check(!this.presets.has(value) && !this.projects.has(value) && !this.sessions.has(value));
      ids.add(key(value));
      return value;
    };
    const stamp = (value: number) => { check(Number.isSafeInteger(value) && value >= 0); return value; };
    const machine_id = machine.id;
    const projects: Project[] = threadOnly ? [this.projects.get(space.projects[0].id)!] : space.projects.map((p) => ({
      machine_id, id: id(p.id, "project"), name: field(p.name), cwd: field(p.cwd, 8192), created_at: stamp(p.created_at),
    }));
    const directories = new Set(projects.map((p) => p.id));
    // A project receipt signs existing destination presets. Verify again
    // here, after signature verification and just before catalog publication.
    const bound = new Map<string, Preset>();
    if (projectOnly) for (const b of space.presets) {
      const live = this.presets.get(b.id);
      check(live?.machine_id === machine_id && !bound.has(b.id) &&
        b.cli === live.cli && b.env_id === live.env_id, "destination configuration changed");
      bound.set(b.id, live);
    }
    const presets = projectOnly ? [] : space.presets.map((b): Preset => {
      check(Object.hasOwn(EFFORTS, b.cli) && (!b.last_effort || EFFORTS[b.cli].includes(b.last_effort)));
      return { machine_id, id: id(b.id, "preset"), cli: b.cli,
        env_id: b.env_id ? key(b.env_id) : undefined, last_effort: b.last_effort,
        created_at: stamp(b.created_at) };
    });
    const agents = new Map(presets.map((b) => [b.id, b]));
    // The receiver signs each final location. A shared checkout needs only
    // one folder, even when a branch rename left two names in the index.
    const checkouts = new Set<string>();
    if (projectOnly && commit) {
      const root = projects[0].cwd.replaceAll("\\", "/") + "/.weft/worktrees/";
      const portable = new Map<string, string>();
      const numbered: [string, string][] = [];
      for (const s of space.sessions) {
        if (!s.worktree) continue;
        const branch = field(s.worktree);
        const leaf = branch.replaceAll("/", "-");
        check(!leaf.startsWith(".") && !/[\\:]/.test(leaf));
        const path = field(s.cwd, 8192).replaceAll("\\", "/");
        if (path === root + leaf) {
          checkouts.add(path);
          continue;
        }
        if (!portable.has(branch)) portable.set(branch, root + "weft-" + await digest(branch));
        const base = portable.get(branch)!;
        if (path === base) checkouts.add(path);
        else if (path.startsWith(base + "-") && /^[1-9]\d{0,3}$/.test(path.slice(base.length + 1)) &&
            Number(path.slice(base.length + 1)) < 1024) numbered.push([path, base]);
      }
      // A second folder for the same branch follows the first in the layout.
      for (const [path, base] of numbered) if (checkouts.has(base)) checkouts.add(path);
    }
    const sessions = space.sessions.map((s): Session => {
      const preset = (projectOnly ? (commit ? bound : this.presets) : agents).get(s.preset_id);
      if (projectOnly) {
        check(preset?.machine_id === machine_id && s.provider_id === undefined);
        const root = projects[0].cwd.replaceAll("\\", "/");
        const path = field(s.cwd, 8192).replaceAll("\\", "/");
        check(commit && s.worktree ? checkouts.has(path) : path === root);
      }
      check(preset && directories.has(s.project_id) && (s.effort === null || EFFORTS[preset.cli].includes(s.effort)));
      return { id: id(s.id, "session"), avatar: stamp(s.avatar) % AVATARS, preset_id: preset.id, project_id: s.project_id, cwd: field(s.cwd, 8192),
        provider_id: commit ? this.provider(machine_id, s.provider_id) : s.provider_id,
        model: s.model ? field(s.model) : null, run_id: key(s.run_id),
        worktree: s.worktree ? field(s.worktree) : null, forked_from: s.forked_from ? key(s.forked_from) : null,
        named: !!s.named, title: s.named ? field(s.title) : "", state: s.state === "error" ? "error" : "idle", needs_access: true,
        pinned: !!s.pinned && !s.archived, archived: s.archived ? random() : null,
        archive_revision: s.archived || s.archive_revision ? this.nextArchive() : undefined,
        unread: !!s.unread, notice: s.unread ? random() : undefined,
        unread_mark: !projectOnly && !s.archived && s.unread_mark ? random() : undefined,
        effort: projectOnly && preset.cli === "agy" ? null : s.effort,
        created_at: stamp(s.created_at), updated_at: stamp(s.updated_at) };
    });
    check(new Set(space.order).size === space.order.length && space.order.every((key) => directories.has(key)));
    if (space.pin_order !== undefined) {
      checkOrder(new Set(sessions.filter((s) => s.pinned).map((s) => s.id)), space.pin_order);
    }
    if (projectOnly) {
      check(!machine.purged.some((id) => ids.has(id)) && !machine.rejected?.some((id) => ids.has(id)));
      if (!commit) return;
      if (threadOnly) return this.commit(sessions);
      // The index cannot see checkouts belonging only to historical runs.
      return this.commit([{ ...machine, guarded_cleanup: true, project_order: [...machine.project_order, projects[0].id] },
        ...projects, ...sessions]);
    }
    if (previous) {
      check(owned.size === ids.size);
      if (request.index_only) {
        // A receipt for a surviving installation cannot replace a later
        // run with an old route, even when all the entity ids match.
        for (const p of projects) check(this.projects.get(p.id)?.cwd === p.cwd);
        for (const b of presets) {
          const old = this.presets.get(b.id);
          check(old?.cli === b.cli && old.env_id === b.env_id);
        }
        for (const s of sessions) {
          const old = this.sessions.get(s.id);
          check(old?.run_id === s.run_id && old.preset_id === s.preset_id && old.project_id === s.project_id &&
            old.provider_id === s.provider_id && old.cwd === s.cwd && old.worktree === s.worktree && old.model === s.model);
        }
      }
    }
    if (!commit) return;
    const defaults = [...this.projects.values(), ...this.presets.values()].filter((row) =>
      row.machine_id === machine.id).map((row) => row.id);
    await this.commit([{ ...machine, project_order: space.order, pin_order: space.pin_order ?? [], pin_ranks: undefined,
      guarded_cleanup: true, rejected: machine.rejected?.filter((key) => !ids.has(key)),
      thread_defaults: [], purged: machine.purged.filter((key) => !ids.has(key)) },
      ...projects, ...presets, ...sessions], defaults, previous?.id);
  }

  hasCheckoutBinding(session: Session, source?: ThreadRevision) {
    const owner = this.owner(session);
    const windows = owner && this.machines.get(owner)?.os === "windows";
    for (const row of this.sessions.values()) {
      if (source && (source.id !== row.id || source.run_id !== row.run_id ||
          source.archive_seen !== (row.archive_revision ?? 0))) continue;
      if (row.project_id !== session.project_id || !row.worktree || row.worktree !== session.worktree ||
          row.archived || row.needs_access) continue;
      if (row.cwd === session.cwd || windows && checkoutKey(row.cwd) === checkoutKey(session.cwd)) return true;
    }
    return false;
  }

  // Only a committed client choice seeds later threads. A fresh context
  // keeps the original thread's settings without changing the user's default.
  async commitChoice(session: Session, { tune, locationOnly, existing }: {
    tune?: boolean; locationOnly?: boolean; existing?: boolean;
  } = {}) {
    const { preset_id, provider_id, model, effort } = session;
    const preset = this.presets.get(preset_id)!;
    const owner = this.machines.get(preset.machine_id)!;
    let machine = existing && !owner.guarded_cleanup ? { ...owner, guarded_cleanup: true } : owner;
    const before = this.sessions.get(session.id);
    const rows: RecordOf[] = [session];
    const defaults = machine.thread_defaults ?? [];
    const changed = !before || before.preset_id !== preset_id || before.provider_id !== provider_id ||
      before.model !== model;
    if (changed && !preset.env_id) {
      const prior = defaults.filter(c => c.preset_id !== preset_id);
      // Antigravity effort options are only known for the current live model.
      const choice = { preset_id, provider_id, model, effort: preset.cli === "agy" ? null : effort };
      machine = { ...machine, thread_defaults: [choice, ...prior] };
    } else if (!changed && !tune && (locationOnly || before.project_id === session.project_id &&
        before.cwd === session.cwd && before.worktree === session.worktree)) {
      // A fresh context or directory move can race a tune while the daemon prepares it.
      rows[0] = { ...session, effort: before.effort };
    } else if (tune && !changed && preset.cli !== "agy" && effort && before.effort !== effort) {
      // Tuning an older thread does not reselect its account, model or harness.
      rows.unshift({ ...preset, last_effort: effort });
      if (defaults.some(c => c.preset_id === preset_id && c.effort !== effort)) {
        const choices = defaults.map(c => c.preset_id === preset_id ? { ...c, effort } : c);
        machine = { ...machine, thread_defaults: choices };
      }
    }
    if (machine !== owner) rows.unshift(machine);
    await this.commit(rows);
  }

  async registerChild(machine: string, parent: Session, child: Session) {
    const revision = (s: Session) => ({ id: s.id, run_id: s.run_id, archive_seen: s.archive_revision ?? 0 });
    const writes = this.records([child]);
    const from = this.owner(parent);
    check(from && this.owner(child) === machine, "unknown parent or child");
    const publish = this.references.child(writes, { from, to: machine, scope: random(32),
      source: revision(parent), target: revision(child), collaborate: true });
    await this.vault.write(writes);
    this.add(child, true);
    publish();
  }

  // The daemon has a durable private snapshot and a live source turn.
  selection(machine: string, value: ThreadSelection): ThreadSelection {
    const preset = this.presets.get(key(value.preset_id));
    check(preset?.machine_id === machine && this.machines.get(machine)?.clis.includes(preset.cli));
    const { provider_id, effort, model } = value;
    check(effort === null || EFFORTS[preset.cli].includes(effort), "unsupported effort");
    return { preset_id: preset.id, provider_id: this.provider(machine, provider_id),
      model: model === null ? null : field(model).trim() || null, effort };
  }

  registerThread(machine: string, registration: Extract<DaemonToHub, { type: "register_thread" }>["registration"]): Session {
    const id = key(registration.id);
    const source = this.observed({ id: registration.source, run_id: registration.run_id, archive_seen: registration.archive_seen });
    const project = this.projects.get(key(registration.project_id));
    const space = this.machines.get(machine);
    check(project && space?.endpoint && this.owner(source) === machine && project.machine_id === machine);
    check(!source.needs_access && !source.archived);
    const selected = this.selection(machine, registration.selection);
    check(!this.machines.has(id) && !this.presets.has(id) && !this.projects.has(id) && id !== source.id);
    const worktree = registration.worktree === null ? null : field(registration.worktree);
    const cwd = field(registration.cwd, 8192);
    if (worktree) {
      const leaf = worktree.replaceAll("/", "-");
      check(leaf && !leaf.startsWith(".") && !/[\\:]/.test(leaf));
      const suffix = "/.weft/worktrees/" + leaf;
      const path = cwd.replaceAll("\\", "/");
      const at = path.lastIndexOf(suffix);
      check(at > 0 && (path.endsWith(suffix) || path[at + suffix.length] === "/") &&
        !path.split("/").some((part) => part === ".." || part === "."));
      const base = (path.slice(0, at) + path.slice(at + suffix.length)).replace(/\/+$/, "");
      const expected = project.cwd.replaceAll("\\", "/").replace(/\/+$/, "");
      check(base === expected || (expected.startsWith("~/") && base.endsWith(expected.slice(1))));
    } else {
      check(worktree === null && cwd === project.cwd);
    }
    check(!this.sessions.has(id) && !retired(space, id));
    return { id, avatar: this.avatar(project.id, id), project_id: project.id, run_id: id, cwd, worktree,
      ...selected, title: "", named: false, pinned: false, archived: null,
      forked_from: null, needs_access: false, state: "idle", unread: true,
      created_at: now(), updated_at: now() };
  }

  // Balance the patterns within each project. A switch of engine or
  // workspace keeps the original tile. A fork gets a new one.
  private avatar(project: string, id: string) {
    const usage = new Uint32Array(AVATARS);
    const last = new Float64Array(AVATARS);
    for (const row of this.sessions.values()) {
      if (row.project_id !== project || row.archived) continue;
      usage[row.avatar]++;
      last[row.avatar] = Math.max(last[row.avatar], row.updated_at);
    }
    let avatar = parseInt(id.slice(-2), 16) % AVATARS;
    for (let i = 0; i < AVATARS && usage[avatar]; i++) {
      if (usage[i] < usage[avatar] || (usage[i] === usage[avatar] && last[i] < last[avatar])) avatar = i;
    }
    return avatar;
  }

  relocate(machine: string, id: string, move: LocationRequest, request_id: string) {
    const old = this.observed({ id, run_id: move.run_id, archive_seen: move.archive_seen });
    check(this.owner(old) === machine && !old.archived && !old.needs_access && !active(old));
    const project = this.projects.get(key(move.project_id));
    check(project && project.machine_id === machine);
    const worktree = move.worktree === null ? null : field(move.worktree);
    check(worktree === null || worktree.length > 0);
    // A branch can move between directories without changing its name.
    check(project.id !== old.project_id || worktree || old.worktree || project.cwd !== old.cwd);
    const session = { ...old, run_id: random(), project_id: project.id, cwd: project.cwd, worktree };
    const command: Preparation = { type: "prepare_run", request_id, id, run_id: old.run_id,
      next: this.spec(session), checkout: false, ticket: key(move.ticket),
      existing: worktree ? { branch: worktree, stamp: key(move.stamp!) } : undefined };
    return { session, command };
  }

  start(m: Start, request_id: string): { machine: string; session: Session; command: Preparation | null } {
    const source = m.type === "fork_session" ? this.observed(m) : undefined;
    const p = this.projects.get(m.type === "fork_session" ? source?.project_id ?? "" : m.project_id);
    const b = this.presets.get(m.type === "fork_session" ? source?.preset_id ?? "" : m.preset_id);
    check(p && b && p.machine_id === b.machine_id, "unknown project or preset");
    const machine = this.machines.get(p.machine_id);
    check(machine?.endpoint, "machine revoked");
    check(!source?.archived);
    const target = random();
    const choice = m.type === "create_session" || m.type === "continue_session" ? m : null;
    const reuse = choice?.reuse;
    const discovered = reuse && "branch" in reuse ? reuse : undefined;
    if (discovered) {
      // Older daemons ignore extra fields and could mistake reuse for creation.
      check(machine.worktree_discovery === true);
      check(!choice?.worktree && !("id" in discovered) && field(discovered.branch).length);
    }
    const branch = discovered?.branch ?? (choice?.worktree ? field(choice.worktree).trim() || null : null);
    const selection = m.type === "fork_session" ? this.selection(machine.id, source!) :
      this.selection(machine.id, { preset_id: b.id, provider_id: m.provider_id, model: m.model, effort: m.effort ?? null });
    const { provider_id, model } = selection;
    const effort = b.cli === "agy" ? null : b.last_effort ?? (b.cli === "codex" ? "xhigh" : "high");
    const checkout = reuse && !("branch" in reuse) ? this.observed(reuse) : undefined;
    check(!checkout || !branch && checkout.project_id === p.id && checkout.worktree &&
      !checkout.archived && !checkout.needs_access);
    // Older clients name the donor thread. Keep its revision through both
    // phases and ask capable daemons to validate the actual checkout.
    const donor = checkout && machine.worktree_discovery && !(m.type === "continue_session" && m.id === checkout.id)
      ? { id: checkout.id, run_id: checkout.run_id, archive_seen: checkout.archive_revision ?? 0 } : undefined;
    const existing = discovered ? { branch: discovered.branch, stamp: key(discovered.stamp) } : donor;
    const cwd = existing ? p.cwd : checkout?.cwd ?? p.cwd;
    if (m.type === "continue_session") {
      const old = this.observed(m);
      check(!active(old) && !old.needs_access && this.owner(old) === machine.id);
      check(!old.archived);
      const session = { ...old, run_id: target, provider_id, model, project_id: p.id, preset_id: b.id,
        effort: b.cli === "agy" ? selection.effort :
          m.effort ?? (this.presets.get(old.preset_id)?.cli === b.cli ? old.effort : effort),
        cwd, worktree: checkout?.worktree ?? branch };
      return { machine: machine.id, session, command: { type: "prepare_run", request_id, id: old.id,
        run_id: old.run_id, next: this.spec(session), checkout: !!branch && !existing, existing } };
    }
    // A native conversation can resolve to a different CLI default model.
    const importingDefault = m.type === "import_session" && b.cli === "agy" && !model;
    const session: Session = {
      id: target, avatar: this.avatar(p.id, target), run_id: target, provider_id, model, project_id: p.id, preset_id: b.id, cwd: source?.cwd ?? cwd,
      worktree: source ? source.worktree : checkout?.worktree ?? branch, forked_from: source?.id ?? null,
      named: source?.named ?? false, title: source?.named ? source.title : "",
      pinned: false, archived: null, needs_access: source?.needs_access ?? false, state: "idle", unread: false,
      effort: source ? source.effort : importingDefault ? null : selection.effort ?? effort,
      context_limit: source?.context_limit,
      created_at: now(), updated_at: now(),
    };
    const through = m.type === "fork_session" ? m.through : undefined;
    if (through !== undefined) {
      check(Array.isArray(through) && through.length === 2 &&
        through[0] <= 0xffffffff && through.every((n) => Number.isSafeInteger(n) && n >= 0));
    }
    const command: Preparation | null = source ? { type: "copy_session", request_id, source: source.id, target, through }
      : m.type === "import_session" ? { type: "import_session", request_id, target, cwd: p.cwd,
          preset_id: b.id, cli_session: field(m.cli_session, 8192), title: session.title }
      : session.worktree && (branch || donor) ? { type: "make_worktree", request_id,
          project_id: p.id, cwd: p.cwd, branch: session.worktree, existing } : null;
    return { machine: machine.id, session, command };
  }
}
