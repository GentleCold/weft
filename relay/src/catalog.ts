import type { Bot, ClientToHub, DaemonToHub, HubToClient, HubToDaemon, Machine, Project, Session, SpaceIndex } from "../../app/src/proto";
import { AVATARS, EFFORTS } from "../../app/src/proto/constants";
import { random, type Vault } from "./vault";

type RecordOf = Machine | Project | Bot | Session;
type Start = Extract<ClientToHub, { type: "create_session" | "fork_session" | "import_session" }>;
export type Hello = Extract<DaemonToHub, { type: "hello" }> & { room: string };
const now = () => Math.floor(Date.now() / 1000);
function check(ok: unknown, reason = "invalid settings"): asserts ok {
  if (!ok) throw new Error(reason);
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
  bots = new Map<string, Bot>();
  sessions = new Map<string, Session>();

  constructor(private vault: Vault, private emit: (m: HubToClient) => void) {}

  private add(record: RecordOf, announce: boolean) {
    if ("bot_id" in record) {
      this.sessions.set(record.id, record);
      if (announce) this.emit({ type: "session_changed", session: record });
    } else if ("cli" in record) {
      this.bots.set(record.id, record);
      if (announce) this.emit({ type: "bot_changed", bot: record });
    } else if ("machine_id" in record) {
      this.projects.set(record.id, record);
      if (announce) this.emit({ type: "project_changed", project: record });
    } else {
      this.machines.set(record.id, record);
      if (announce) this.emit({ type: "machine_changed", machine: record });
    }
  }

  async load() {
    for await (const row of this.vault.entries<RecordOf>()) this.add(row, false);
  }

  /** Preserve the index for recovery, never credentials or routes to a removed machine. */
  async revoke(id: string) {
    const changes: Machine[] = [];
    for (const machine of this.machines.values()) {
      if (machine.id === id) changes.push({ ...machine, endpoint: undefined, online: false, via: null });
      else if (machine.via === id) changes.push({ ...machine, via: null });
    }
    if (changes.length) await this.commit(changes);
  }

  async commit(rows: RecordOf[], remove: string[] = [], retire?: string) {
    const writes = new Map<string, unknown>();
    for (const row of rows) writes.set(row.id, "online" in row ? { ...row, online: false } : row);
    for (const id of remove) writes.set(id, undefined);
    if (retire) writes.set(retire, undefined);
    await this.vault.write(writes);
    for (const row of rows) this.add(row, !retire);
    if (retire) {
      this.machines.delete(retire);
      this.emit(this.snapshot());
    }
    for (const id of remove) {
      if (this.sessions.delete(id)) this.emit({ type: "session_deleted", id });
      if (this.projects.delete(id)) this.emit({ type: "project_deleted", id });
      if (this.bots.delete(id)) this.emit({ type: "bot_deleted", id });
    }
  }

  snapshot(): HubToClient {
    return { type: "snapshot", machines: [...this.machines.values()], bots: [...this.bots.values()],
      projects: [...this.projects.values()], sessions: [...this.sessions.values()],
      push: "", provider: { key_set: false, local_profiles: true, base_url: "" } };
  }

  async register(id: string, public_key: string, hello: Hello) {
    const old = this.machines.get(id);
    check(hello.machine_id === id && hello.room === key(hello.room) && Array.isArray(hello.clis));
    check(![...this.machines.values()].some((m) => m.id !== id && m.endpoint?.room === hello.room));
    const clis = [...new Set(hello.clis)].filter((cli) => Object.hasOwn(EFFORTS, cli));
    const dedicated = old?.endpoint?.dedicated ?? (hello.dedicated === true);
    check(dedicated === (hello.dedicated === true));
    await this.commit([{ id, endpoint: { room: hello.room, public_key, dedicated,
      isolated: dedicated || !!old?.endpoint?.isolated },
      name: old?.named ? old.name : field(hello.name), named: !!old?.named, os: field(hello.os, 80),
      clis, version: field(hello.version, 80), online: false, persistent: hello.persistent === true,
      fork_at: hello.fork_at === true, project_history: hello.project_history === true,
      ensure_directory: hello.ensure_directory === true, project_order: old?.project_order ?? [],
      trash: old?.trash ?? {}, purged: old?.purged ?? [], via: old?.via ?? null }]);
  }

  online(id: string, online: boolean, emit = true) {
    const machine = this.machines.get(id);
    if (machine && machine.online !== online) this.add({ ...machine, online }, emit);
  }

  owner(s: Session) {
    return this.bots.get(s.bot_id)?.machine_id;
  }

  config(machine: Machine): HubToDaemon {
    const exit = machine.via && this.machines.get(machine.via);
    const bots = [...this.bots.values()].filter((bot) => bot.machine_id === machine.id);
    const sessions = [...this.sessions.values()].filter((one) => this.owner(one) === machine.id)
      .map(({ id, bot_id, project_id, needs_access, cwd, model, effort, worktree }) => ({
        id, bot_id, needs_access, cwd, model, effort: !machine.persistent && effort === "persistent" ? "xhigh" : effort, worktree,
        recycled: [id, bot_id, project_id].some((key) => !!machine.trash[key]),
      }));
    return { type: "config", generation: 1, purged: machine.purged, bots, sessions, provider: null,
      via: exit ? { machine_id: exit.id, name: exit.name } : null };
  }

  async isolate(id: string, isolated: boolean) {
    const machine = this.machines.get(id);
    check(machine?.endpoint && !machine.endpoint.dedicated && typeof isolated === "boolean");
    const changes = [{ ...machine, endpoint: { ...machine.endpoint, isolated }, via: isolated ? null : machine.via }];
    if (isolated) {
      for (const other of this.machines.values()) {
        if (other.via === id && other.endpoint) changes.push({ ...other, endpoint: other.endpoint, via: null });
      }
    }
    await this.commit(changes);
  }

  async status(machine: string, message: Extract<DaemonToHub, { type: "session_status" }>) {
    const session = this.sessions.get(message.id);
    if (!session || this.owner(session) !== machine) return;
    const state = message.state;
    check(["idle", "running", "needs_input", "error"].includes(state));
    if (session.state === state) return;
    const notify = state !== "running" && (state !== "idle" || session.state === "running" || session.state === "needs_input");
    await this.commit([{ ...session, state, updated_at: now(), unread: notify || session.unread }]);
    if (notify) this.emit({ type: "notify", session_id: session.id, title: session.title || "Weft", text: state, pushed: false });
  }

  async update(m: ClientToHub): Promise<string | undefined> {
    switch (m.type) {
      case "save_project": {
        const p = m.project;
        const old = p.id ? this.projects.get(p.id) : undefined;
        const machine_id = old?.machine_id ?? p.machine_id;
        const cwd = old?.cwd ?? field(p.cwd, 8192).trim();
        const machine = this.machines.get(machine_id);
        check(machine && cwd && (!p.id || old));
        if (!old && [...this.projects.values()].some((one) => one.machine_id === machine_id &&
          one.cwd === cwd && !machine.trash[one.id])) return;
        const name = field(p.name).trim() || cwd.split(/[/\\]/).filter(Boolean).at(-1) || cwd;
        await this.commit([{ id: old?.id ?? random(), name, machine_id, cwd, created_at: old?.created_at ?? now() }]);
        return;
      }
      case "save_bot": {
        const b = m.bot;
        const old = b.id ? this.bots.get(b.id) : undefined;
        const machine_id = old?.machine_id ?? b.machine_id;
        const cli = old?.cli ?? b.cli;
        if (!old && this.machines.get(machine_id)?.endpoint?.dedicated) {
          check(![...this.bots.values()].some((bot) => bot.machine_id === machine_id), "dedicated machine");
        }
        check(Object.hasOwn(b, "model") && (!b.id || old) && (old || this.machines.get(machine_id)?.clis.includes(cli)));
        check(!Object.keys(b.env).length && typeof b.native_auth === "boolean" &&
          (b.native_auth ? !b.provider_id : !!b.provider_id), "choose a local provider or a CLI account");
        const model = b.model ? field(b.model).trim() || null : null;
        const changed = old && old.model !== model ? [...this.sessions.values()]
          .filter((session) => session.bot_id === old.id).map((session) => ({ ...session, model })) : [];
        await this.commit([{ id: old?.id ?? random(), name: field(b.name), machine_id, cli,
          model, last_effort: old?.last_effort, native_auth: b.native_auth,
          provider_id: b.provider_id ? key(b.provider_id) : undefined, env_id: b.env_id ? key(b.env_id) : undefined,
          env: {}, avatar: old?.avatar ?? this.bots.size % AVATARS, created_at: old?.created_at ?? now() }, ...changed]);
        return machine_id;
      }
      case "order_projects": {
        const machine = this.machines.get(m.machine_id);
        check(machine && Array.isArray(m.ids));
        const ids = new Set([...this.projects.values()].filter((p) => p.machine_id === machine.id && !machine.trash[p.id])
          .map((p) => p.id));
        check(ids.size === m.ids.length && m.ids.every((id) => ids.delete(id)), "the directory list changed");
        await this.commit([{ ...machine, project_order: m.ids }]);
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
      case "recycle": case "purge": case "restore": return this.trash(m);
      case "mark_read": case "tune_session": case "rename_session": case "set_session": case "confirm_access": {
        const session = this.sessions.get(m.id);
        check(session);
        const next = { ...session };
        if (m.type === "mark_read") next.unread = false;
        if (m.type === "confirm_access") next.needs_access = false;
        if (m.type === "rename_session") { next.title = field(m.title); next.named = true; }
        if (m.type === "set_session") {
          if (typeof m.pinned === "boolean") next.pinned = m.pinned;
          if (typeof m.archived === "boolean") next.archived = m.archived;
          if (next.archived) next.pinned = false;
        }
        if (m.type === "tune_session") {
          const bot = this.bots.get(next.bot_id)!;
          check(m.effort && EFFORTS[bot.cli].includes(m.effort));
          check(m.effort !== "persistent" || this.machines.get(bot.machine_id)?.persistent);
          next.effort = m.effort;
          await this.commit([{ ...bot, last_effort: m.effort }, next]);
          return bot.machine_id;
        }
        await this.commit([next]);
        return m.type === "confirm_access" ? this.owner(session) : undefined;
      }
      default: throw new Error("unsupported hub command");
    }
  }

  async restore(space: SpaceIndex, replaces?: string, projectOnly = false) {
    const machine = this.machines.get(key(space.machine_id));
    check(machine?.online);
    if (projectOnly) {
      check(machine.project_history && !machine.endpoint?.isolated && !replaces && space.projects.length === 1 &&
        !space.bots.length && !space.order.length && !Object.keys(space.trash).length && space.sessions.length &&
        space.projects[0].cwd && ![...this.projects.values()].some((p) =>
          p.machine_id === machine.id && p.cwd === space.projects[0].cwd));
    } else {
      check(![...this.bots.values(), ...this.projects.values()].some((one) =>
        one.machine_id === space.machine_id), "choose an empty machine");
    }
    check(!machine.endpoint?.dedicated || space.bots.length <= 1, "dedicated machine");
    // Moving a revoked identity must not drop a newer session, or claim
    // records belonging to any other machine. Check the entire set by kind.
    const previous = replaces === undefined ? undefined : this.machines.get(key(replaces));
    const owned = new Map<string, string>();
    if (replaces !== undefined) {
      check(previous && !previous.online && !previous.endpoint);
      for (const p of this.projects.values()) if (p.machine_id === replaces) owned.set(p.id, "project");
      for (const b of this.bots.values()) if (b.machine_id === replaces) owned.set(b.id, "bot");
      for (const s of this.sessions.values()) if (this.owner(s) === replaces) owned.set(s.id, "session");
    }
    const ids = new Set<string>();
    const id = (value: string, kind: string) => {
      check(!ids.has(value) && !this.machines.has(value));
      if (previous) check(owned.get(value) === kind);
      else check(!this.bots.has(value) && !this.projects.has(value) && !this.sessions.has(value));
      ids.add(key(value));
      return value;
    };
    const stamp = (value: number) => { check(Number.isSafeInteger(value) && value >= 0); return value; };
    const machine_id = machine.id;
    const projects = space.projects.map((p) => ({
      machine_id, id: id(p.id, "project"), name: field(p.name), cwd: field(p.cwd, 8192), created_at: stamp(p.created_at),
    }));
    const directories = new Set(projects.map((p) => p.id));
    const bots = space.bots.map((b): Bot => {
      check(Object.hasOwn(EFFORTS, b.cli) && typeof b.native_auth === "boolean" && !Object.keys(b.env).length);
      check(!b.last_effort || EFFORTS[b.cli].includes(b.last_effort));
      return { machine_id, id: id(b.id, "bot"), name: field(b.name), cli: b.cli, env: {}, native_auth: b.native_auth,
        provider_id: b.provider_id ? key(b.provider_id) : undefined, env_id: b.env_id ? key(b.env_id) : undefined,
        last_effort: b.last_effort, model: b.model ? field(b.model) : null,
        avatar: stamp(b.avatar) % AVATARS, created_at: stamp(b.created_at) };
    });
    const agents = new Map(bots.map((b) => [b.id, b]));
    const sessions = space.sessions.map((s): Session => {
      const bot = (projectOnly ? this.bots : agents).get(s.bot_id);
      if (projectOnly) check(bot?.machine_id === machine_id && !machine.trash[s.bot_id] &&
        s.cwd === projects[0].cwd && s.worktree === null);
      check(bot && directories.has(s.project_id) && (s.effort === null || EFFORTS[bot.cli].includes(s.effort)));
      return { id: id(s.id, "session"), bot_id: bot.id, project_id: s.project_id, cwd: field(s.cwd, 8192),
        worktree: s.worktree ? field(s.worktree) : null, forked_from: s.forked_from ? key(s.forked_from) : null,
        named: !!s.named, title: s.named ? field(s.title) : "", state: "idle", needs_access: true,
        pinned: !!s.pinned && !s.archived, archived: !!s.archived, unread: !!s.unread,
        effort: s.effort, model: bot.model, created_at: stamp(s.created_at), updated_at: stamp(s.updated_at) };
    });
    check(space.order.every((key) => directories.has(key)));
    const trash: Record<string, number> = {};
    for (const [key, at] of Object.entries(space.trash)) { check(ids.has(key)); trash[key] = stamp(at); }
    if (projectOnly) {
      check(!machine.purged.some((id) => ids.has(id)));
      return this.commit([{ ...machine, project_order: [...machine.project_order, projects[0].id] }, ...projects, ...sessions]);
    }
    if (previous) check(owned.size === ids.size);
    await this.commit([{ ...machine, project_order: space.order, trash, purged: machine.purged.filter((key) => !ids.has(key)) },
      ...projects, ...bots, ...sessions], [], previous?.id);
  }

  async empty(entries: Record<string, number>, sessions: string[]) {
    const changed = "the recycle bin changed";
    const machines = [...this.machines.values()].filter((one) => Object.keys(one.trash).length);
    const current = machines.flatMap((m) => Object.entries(m.trash));
    check(current.length && entries && current.length === Object.keys(entries).length &&
      current.every(([id, at]) => entries[id] === at), changed);
    const remove = new Set(Object.keys(entries));
    const targets = [...this.sessions.values()].filter((s) =>
      remove.has(s.id) || remove.has(s.bot_id) || remove.has(s.project_id));
    check(Array.isArray(sessions) && sessions.length === targets.length, changed);
    const confirmed = new Set(sessions);
    check(targets.every((s) => confirmed.has(s.id)), changed);
    check(!targets.some((s) => s.state === "running" || s.state === "needs_input"), "stop running sessions");
    for (const session of targets) remove.add(session.id);
    const rows = machines.map((machine) => ({ ...machine, trash: {},
      project_order: machine.project_order.filter((id) => !remove.has(id)),
      purged: [...machine.purged, ...targets.filter((s) => this.owner(s) === machine.id).map((s) => s.id)] }));
    await this.commit(rows, [...remove]);
  }

  private async trash(m: Extract<ClientToHub, { type: "recycle" | "purge" | "restore" }>) {
    const id = key(m.id);
    const session = this.sessions.get(id);
    const owner = this.bots.get(id)?.machine_id ?? this.projects.get(id)?.machine_id ??
      (session ? this.owner(session) : undefined);
    const machine = owner && this.machines.get(owner);
    check(machine);
    const trash = { ...machine.trash };
    const affected = [...this.sessions.values()].filter((one) => [one.id, one.project_id, one.bot_id].includes(id));
    const remove = new Set<string>();
    if (m.type === "restore") {
      check(!session || !trash[session.bot_id] && !trash[session.project_id], "restore the project and bot first");
      delete trash[id];
    } else {
      check(!affected.some((one) => one.state === "running" || one.state === "needs_input"), "stop the session first");
      if (m.type === "recycle") trash[id] ??= Date.now();
      else {
        check(trash[id] && m.deleted_at === trash[id], "the trash changed");
        remove.add(id);
        for (const row of affected) remove.add(row.id);
        for (const gone of remove) delete trash[gone];
      }
    }
    const purged = remove.size ? [...machine.purged, ...affected.map((s) => s.id)] : machine.purged;
    await this.commit([{ ...machine, trash, purged,
      project_order: machine.project_order.filter((key) => !remove.has(key)) }], [...remove]);
    return machine.id;
  }

  start(m: Start, request_id: string): { machine: string; session: Session; command: HubToDaemon | null } {
    const source = m.type === "fork_session" ? this.sessions.get(m.id) : undefined;
    const p = this.projects.get(m.type === "fork_session" ? source?.project_id ?? "" : m.project_id);
    const b = this.bots.get(m.type === "fork_session" ? source?.bot_id ?? "" : m.bot_id);
    check(p && b && p.machine_id === b.machine_id, "unknown project or bot");
    const machine = this.machines.get(p.machine_id)!;
    check(!machine.trash[b.id] && !machine.trash[p.id] && !(source && machine.trash[source.id]), "in recycle bin");
    const target = random();
    const requested = m.type === "create_session" ? m.worktree : null;
    const branch = requested ? field(requested).trim() || null : null;
    const session: Session = {
      id: target, project_id: p.id, bot_id: b.id, cwd: source?.cwd ?? p.cwd,
      worktree: source ? source.worktree : branch, forked_from: source?.id ?? null,
      named: source?.named ?? false, title: source?.named ? source.title : "",
      pinned: false, archived: false, needs_access: source?.needs_access ?? false, state: "idle", unread: false,
      model: b.model, effort: source?.effort ?? b.last_effort ?? (b.cli === "codex" ? "xhigh" : b.cli === "claude" ? "high" : null),
      created_at: now(), updated_at: now(),
    };
    const through = m.type === "fork_session" ? m.through : undefined;
    if (through !== undefined) {
      check(Array.isArray(through) && through.length === 2 &&
        through.every((n) => Number.isSafeInteger(n) && n >= 0 && n <= 0xffffffff));
      check(machine.fork_at, "update daemon");
    }
    const command: HubToDaemon | null = source ? { type: "copy_session", request_id, source: source.id, target, through }
      : m.type === "import_session" ? { type: "import_session", request_id, target, cwd: p.cwd,
          bot_id: b.id, cli_session: field(m.cli_session, 8192), title: session.title }
      : branch ? { type: "make_worktree", request_id, cwd: p.cwd, branch, automatic: false } : null;
    return { machine: machine.id, session, command };
  }
}
