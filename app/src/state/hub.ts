// The control plane: this device's pairing and the hub's view of machines,
// projects, bots, sessions and the provider. The hub sends a full snapshot on connect
// and changes after it, so this store is always a copy of the hub's state.
// The lists are kept on the device (lib/cache.ts), so the app starts with
// what it last knew while the hub is still on its way.

import { createMemo, createSignal, createStore, merge, snapshot, untrack } from "solid-js";

import { clearCache, pruneSessions, readLists, writeLists } from "../lib/cache";
import { phone } from "../lib/device";
import { t } from "../strings";
import { machineSecret, relayKey } from "../lib/cloud";
import { createLink, type Link, type LinkStatus } from "../lib/link";
import { byId, removeById, upsertById } from "../lib/list";
import { dismiss, notify } from "../lib/notify";
import { createRequests } from "../lib/requests";
import { HUB_NODE, type Meeting, roomOf } from "../lib/tunnel";
import type {
  Bot,
  BotInput,
  ClientToHub,
  HubToClient,
  Machine,
  Project,
  ProjectInput,
  ProviderView,
  Release,
  Session,
  SpaceIndex,
} from "../proto";
import { forgetHub, loadPairing, type Pairing } from "./pairing";
import { dropPending } from "./attachments";
import { clearFiles } from "./files";
import { forgetPictures } from "./pictures";
import { outbox } from "./outbox";
import { atDevice, onPresence } from "./presence";
import { ask, closeAll, disconnectMachine, forget, preloadRecent, resumePending, suspendSession, type Target } from "./sessions";
import { closePane, closeSessionViews, closeViews, looking, setZoomed } from "./ui";

interface HubState {
  /** Null until this device has been paired with a hub. */
  pairing: Pairing | null;
  status: LinkStatus;
  /** Why the hub refused, when `status` is "rejected". */
  reason: string;
  /** The hub's version; "" until it has answered. */
  version: string;
  /** How long the hub takes to answer, in ms; null until it has. */
  delay: number | null;
  /** True once the lists are filled: by the first snapshot, or before it
   *  with what the device kept. */
  loaded: boolean;
  machines: Machine[];
  projects: Project[];
  bots: Bot[];
  sessions: Session[];
  provider: ProviderView;
  /** The newest release of Weft, once the hub has learnt of it, or the one
   *  a hub named as it refused this device. */
  release: Release | null;
}

function blank(pairing: Pairing | null): HubState {
  return {
    pairing,
    status: "offline",
    reason: "",
    version: "",
    delay: null,
    loaded: false,
    machines: [],
    projects: [],
    bots: [],
    sessions: [],
    provider: { local_profiles: false, base_url: "", key_set: false },
    release: null,
  };
}

const [raw, setHub] = createStore<HubState>(blank(null));
const hidden = createMemo(() => new Set(raw.machines.flatMap((machine) => Object.keys(machine.trash ?? {}))));
const projects = createMemo(() => {
  const rank = new Map<string, number>();
  for (const machine of raw.machines) (machine.project_order ?? []).forEach((id, index) => rank.set(id, index));
  const order = (project: Project) => rank.get(project.id) ?? Infinity;
  return raw.projects.filter((project) => !hidden().has(project.id)).sort((left, right) =>
    order(left) - order(right) || left.created_at - right.created_at || left.id.localeCompare(right.id));
});
const bots = createMemo(() => raw.bots.filter((bot) => !hidden().has(bot.id)));
const sessions = createMemo(() => raw.sessions.filter((session) =>
  !hidden().has(session.id) && !hidden().has(session.project_id) && !hidden().has(session.bot_id)));
export const hub = merge(raw, {
  get projects() { return projects(); },
  get bots() { return bots(); },
  get sessions() { return sessions(); },
});

export const missingMessages = createMemo(() => {
  const listed = new Set(raw.sessions.map((session) => session.id));
  return outbox.list.filter((entry) => !listed.has(entry.sessionId));
});

export const trash = createMemo(() => raw.machines.flatMap((machine) =>
  Object.entries(machine.trash ?? {}).flatMap(([id, at]) => {
    const project = byId(raw.projects, id);
    const bot = byId(raw.bots, id);
    const session = byId(raw.sessions, id);
    if (!project && !bot && !session) return [];
    const kind = project ? "project" as const : bot ? "bot" as const : "session" as const;
    const name = project?.name ?? bot?.name ?? session?.title;
    const count = raw.sessions.filter((entry) => entry.bot_id === id || entry.project_id === id).length;
    const parent = session && (hidden().has(session.project_id) || hidden().has(session.bot_id));
    return [{ id, at, name, kind, count, parent, machine: machine.name }];
  })).sort((left, right) => right.at - left.at));

export const [approvals, setApprovals] = createSignal<Extract<HubToClient, { type: "device_approvals" }>>();
export const [hubError, setHubError] = createSignal("");

export function confirmAccess(id: string): void {
  link?.send({ type: "confirm_access", id });
}

export function restore(id: string): void {
  link?.send({ type: "restore", id });
}

export function purge(id: string, deleted_at: number): void {
  link?.send({ type: "purge", id, deleted_at });
}

/** Capture exactly what the user saw, including children shared by two
 *  deleted parents. New items cannot hitch a ride on an old confirmation. */
export function trashSelection() {
  const items = trash();
  const entries: Record<string, number> = Object.fromEntries(items.map(({ id, at }) => [id, at]));
  const sessions = raw.sessions.filter((s) => [s.id, s.bot_id, s.project_id].some((id) => Object.hasOwn(entries, id)))
    .map((s) => s.id);
  return {
    projects: items.filter((item) => item.kind === "project").length,
    bots: items.filter((item) => item.kind === "bot").length,
    sessions: sessions.length,
    async empty() {
      const result = await request((request_id) => ({ type: "empty_trash", request_id, entries, sessions }), "trash_emptied");
      if (result.error) throw new Error(result.error);
    },
  };
}

export function orderProjects(machine_id: string, ids: string[]): void {
  if (!link?.send({ type: "order_projects", machine_id, ids })) return;
  setHub((draft) => {
    const machine = byId(draft.machines, machine_id);
    if (machine) machine.project_order = ids;
  });
}

let link: Link<ClientToHub> | undefined;
const requests = createRequests<HubToClient>();

/** Keeps the release a hub named as it refused this device, so an app that
 *  is too old for the hub can offer it. */
export function keepRelease(release: Release | null | undefined): void {
  if (!release) return;
  setHub((draft) => {
    draft.release = release;
  });
}

/** Forgets the hub. */
export async function unpair(): Promise<void> {
  disconnect();
  window.clearTimeout(keepTimer);
  for (const session of raw.sessions) dropPending(session.id);
  closeViews();
  setZoomed(null);
  clearFiles();
  try {
    await clearCache();
    forgetHub();
  } catch (error) {
    void resume();
    throw error;
  }
}

/** Connects to the hub this device was paired with earlier, if any, and
 *  shows what the device kept of it until the hub has answered. */
export async function resume(): Promise<void> {
  let pairing: Pairing | null;
  try {
    pairing = await loadPairing();
  } catch {
    setHub((draft) => { draft.status = "rejected"; draft.reason = t.pair.keyLost; });
    return;
  }
  if (!pairing || link) return;
  setHub((draft) => { draft.pairing = pairing; });
  if (pairing.privateKey && new URL(pairing.relay).pathname === "/") {
    setHub((draft) => { draft.status = "rejected"; draft.reason = t.pair.pathNeeded; });
    return;
  }
  connect(pairing);
  void readLists<Lists>().then((lists) => {
    if (!lists || !link || untrack(() => hub.loaded)) return;
    setHub((draft) => fill(draft, lists));
  });
}

/** What a snapshot of the hub holds. */
type Lists = Pick<HubState, "machines" | "projects" | "bots" | "sessions" | "provider">;

function fill(draft: HubState, lists: Lists): void {
  draft.machines = lists.machines;
  draft.projects = lists.projects;
  draft.bots = lists.bots;
  draft.sessions = lists.sessions;
  draft.provider = lists.provider;
  draft.loaded = true;
}

/** The lists are kept on the device this long after they changed. */
const KEEP_DELAY = 1000;
let keepTimer: number | undefined;

function keepSoon(): void {
  window.clearTimeout(keepTimer);
  keepTimer = window.setTimeout(() => {
    const { machines, projects, bots, sessions, provider } = snapshot(raw);
    void writeLists({ machines, projects, bots, sessions, provider } satisfies Lists);
  }, KEEP_DELAY);
}

export async function saveProject(project: ProjectInput): Promise<void> {
  const saved = await request((request_id) => ({ type: "save_project", project, request_id }), "project_saved");
  if (saved.error) throw new Error(saved.error);
}

export function deleteProject(id: string): void {
  link?.send({ type: "recycle", id });
}

export function saveBot(bot: BotInput): void {
  link?.send({ type: "save_bot", bot });
}

export function deleteBot(id: string): void {
  link?.send({ type: "recycle", id });
}

/** Creates a session in the directory of the bot's project; with
 *  `worktree`, in a new git worktree on that branch. Resolves with the id of
 *  the new session; rejects with the reason there is none. */
export function createSession(botId: string, projectId: string, worktree: string | null = null): Promise<string> {
  // Protocol 5 before direct project sessions interpreted null as auto-checkout.
  const branch = worktree?.trim() || "";
  return sessionFrom((request_id) => ({
    type: "create_session", request_id, bot_id: botId, project_id: projectId, worktree: branch,
  }));
}

/** Forks a session: a new one of the same bot that begins with a copy of
 *  the conversation as it stands. Resolves with the id of the fork; rejects
 *  with the reason there is none. */
export function forkSession(id: string, through?: [number, number]): Promise<string> {
  return sessionFrom((request_id) => ({ type: "fork_session", request_id, id, through }));
}

/** Opens a conversation the bot's CLI keeps by itself as a session of the
 *  bot, which begins with a copy of it. Resolves with the id of the
 *  session; rejects with the reason there is none. */
export function importSession(botId: string, projectId: string, cliSession: string, title: string): Promise<string> {
  return sessionFrom((request_id) => ({
    type: "import_session",
    request_id,
    bot_id: botId,
    project_id: projectId,
    cli_session: cliSession,
    title: hub.pairing?.privateKey ? "" : title,
  }));
}

/** Changes a session here at once, where the hub is told: what the hub
 *  says of the session afterwards is what counts, and it says the same
 *  unless it never heard. */
function change(id: string, fields: Partial<Session>, message: ClientToHub): void {
  if (!link?.send(message)) return;
  setHub((draft) => {
    const session = byId(draft.sessions, id);
    if (session) Object.assign(session, fields);
  });
}

export function renameSession(id: string, title: string): void {
  change(id, { title, named: true }, { type: "rename_session", id, title });
}

export function renameMachine(id: string, name: string): void {
  link?.send({ type: "rename_machine", id, name });
}

export function tuneSession(id: string, effort: Session["effort"]): void {
  const model = byId(hub.sessions, id)?.model ?? null;
  change(id, { effort }, { type: "tune_session", id, model, effort });
}

/** Pins or archives a session, or takes that back. */
export function setSession(id: string, mark: { pinned?: boolean; archived?: boolean }): void {
  const fields = mark.archived ? { archived: true, pinned: false } : mark.pinned ? { pinned: true, archived: false } : mark;
  change(id, fields, { type: "set_session", id, pinned: fields.pinned ?? null, archived: fields.archived ?? null });
}

export function deleteSession(id: string): void {
  link?.send({ type: "recycle", id });
}

export function markRead(id: string): void {
  link?.send({ type: "mark_read", id });
}

/** Sends the model requests of a machine's agents out through the machine
 *  `via`, for a machine that cannot reach the provider itself; from the
 *  machine itself again with null. */
export function routeMachine(id: string, via: string | null): void {
  link?.send({ type: "route_machine", id, via });
}

/** A code that lets one more device join this hub, and the QR code that
 *  says the same, one string of 0 and 1 per row. Rejects with the reason
 *  there is none. */
export async function newPairing(): Promise<{ code: string; qr: string[]; seconds: number }> {
  const reply = await request((request_id) => ({ type: "new_pairing", request_id }), "pairing_code");
  if (reply.error) throw new Error(reply.error);
  return reply;
}

/** Only pre-migration bots still use the self-hosted hub's model list. */
export async function legacyModels(): Promise<string[]> {
  const reply = await request((request_id) => ({ type: "list_models", request_id }), "models");
  if (reply.error) throw new Error(reply.error);
  return reply.models;
}

export function projectOf(session: Session): Project | undefined {
  return byId(hub.projects, session.project_id);
}

export function machineOf(bot: Bot | undefined): Machine | undefined {
  return byId(hub.machines, bot?.machine_id);
}

// Cache entries can describe a revoked machine. Only a live snapshot may
// supply connection details. Invalidate references held by background work too.
const targets = new Map<string, Target>();
const [targetVersion, refreshTargets] = createSignal(0);
function authorize(machines: Machine[], full: boolean): void {
  const privateKey = raw.pairing?.privateKey;
  if (!privateKey) return;
  const ids = new Set(machines.map((m) => m.id));
  let changed = false;
  const remove = (id: string) => {
    if (!targets.delete(id)) return;
    disconnectMachine(id);
    changed = true;
  };
  if (full) for (const id of targets.keys()) if (!ids.has(id)) remove(id);
  for (const { id, endpoint } of machines) {
    const secret = endpoint && machineSecret(privateKey, endpoint);
    const old = targets.get(id);
    if (old && endpoint && old.meeting.room === endpoint.room && old.meeting.secret === secret) continue;
    remove(id);
    if (!endpoint || !secret) continue;
    const target: Target = {
      machineId: id,
      meeting: { url: raw.pairing!.relay, room: endpoint.room, node: id, secret, relayKey: relayKey(privateKey) },
      valid: () => targets.get(id) === target,
    };
    targets.set(id, target);
    changed = true;
  }
  if (changed) refreshTargets((v) => v + 1);
}

/** Where a machine listens, once this device is paired. */
export function targetOfMachine(machineId: string): Target | undefined {
  if (!hub.pairing) return undefined;
  if (hub.pairing.privateKey) {
    targetVersion();
    return targets.get(machineId);
  }
  return { machineId, meeting: meetingOf(hub.pairing, machineId) };
}

/** Where a session's content lives, once the hub's state is known. */
export function targetOf(sessionId: string): Target | undefined {
  const session = byId(hub.sessions, sessionId);
  const machine = machineOf(byId(hub.bots, session?.bot_id));
  return machine && targetOfMachine(machine.id);
}

/** Where a node of the hub this device is paired with listens. */
function meetingOf(pairing: Pairing, node: string): Meeting {
  return { url: pairing.relay, room: roomOf(pairing.token), node, secret: pairing.token };
}

function connect(pairing: Pairing): void {
  link = createLink<HubToClient, ClientToHub>({
    meeting: meetingOf(pairing, HUB_NODE),
    controlKey: pairing.privateKey,
    onMessage: receive,
    onStatus: (status, note) => {
      if (status === "online") reportPresence();
      else {
        setApprovals(undefined);
        requests.abandon();
        authorize([], true);
      }
      setHub((draft) => {
        draft.status = status;
        draft.reason = note.reason ?? "";
        if (status === "online") draft.version = note.version ?? "";
        else draft.delay = null;
      });
      keepRelease(note.release);
    },
    onDelay: (ms) =>
      setHub((draft) => {
        draft.delay = ms;
      }),
  });
}

function disconnect(): void {
  window.clearTimeout(titleTimer);
  titleTimer = undefined;
  allTitles = false;
  pendingTitles.clear();
  authorize([], true);
  link?.close();
  link = undefined;
  requests.abandon();
  closeAll();
}

/** Asks the hub and resolves with its reply, which is of type `expect`.
 *  Rejects when the hub cannot be reached. */
async function request<K extends HubToClient["type"]>(
  make: (requestId: string) => ClientToHub,
  expect: K,
): Promise<Extract<HubToClient, { type: K }>> {
  const reply = await requests.ask((id) => link?.send(make(id)) ?? false, expect === "session_created" || expect === "hub_updating" ? 910_000 : 90_000);
  if (reply.type !== expect) throw new Error("unexpected reply");
  return reply as Extract<HubToClient, { type: K }>;
}

/** Keep recycled entries in the portable index. Credentials and the
 *  automatically generated first line of a conversation stay off the hub. */
export function canAddBot(machineId: string): boolean {
  return !byId(raw.machines, machineId)?.endpoint?.dedicated || !raw.bots.some((b) => b.machine_id === machineId);
}

export function emptyMachines() {
  const occupied = new Set([...raw.bots, ...raw.projects].map((one) => one.machine_id));
  return raw.machines.filter((machine) => machine.online && !occupied.has(machine.id));
}

export function transferBots(machineId: string) {
  return raw.bots.filter((b) => b.machine_id === machineId).map((b) => ({
    id: b.id, cli: b.cli, env_id: b.env_id ?? (Object.keys(b.env).length ? b.id : null),
    provider_id: b.provider_id ?? (!b.native_auth && raw.provider.base_url ? machineId : null),
  }));
}

export function portableSpaces() {
  const { machines, bots, projects, sessions } = snapshot(raw);
  return machines.map((machine) => {
    const machine_id = machine.id;
    const agents = bots.filter((bot) => bot.machine_id === machine_id);
    const refs = new Map(transferBots(machine_id).map((b) => [b.id, b]));
    const space: SpaceIndex = {
      machine_id, order: machine.project_order, trash: machine.trash,
      projects: projects.filter((p) => p.machine_id === machine_id),
      bots: agents.map((b) => ({ ...b, env: {}, env_id: refs.get(b.id)?.env_id ?? undefined,
        provider_id: refs.get(b.id)?.provider_id ?? undefined })),
      sessions: sessions.filter((s) => refs.has(s.bot_id)).map((s) => ({ ...s, title: s.named ? s.title : "" })),
    };
    return { name: machine.name, space };
  });
}

export function projectAt(machine: string, cwd: string) {
  return raw.projects.find((p) => p.machine_id === machine && p.cwd === cwd);
}

export async function importProject(space: SpaceIndex) {
  const project = space.projects[0];
  const existing = projectAt(space.machine_id, project.cwd);
  if (existing?.id === project.id) return;
  if (existing) throw new Error(t.project.duplicate);
  const reply = await request((request_id) => ({ type: "import_project", request_id, space }), "space_restored");
  if (reply.error) throw new Error(reply.error);
}

export async function restoreSpace(space: SpaceIndex, replaces?: string) {
  const result = await request((request_id) => ({ type: "restore_space", request_id, space, replaces }), "space_restored");
  if (result.error) throw new Error(result.error);
}

/** The id of the session a request made; rejects with the reason there is none. */
async function sessionFrom(make: (requestId: string) => ClientToHub): Promise<string> {
  const reply = await request(make, "session_created");
  if (!reply.session_id) throw new Error(reply.error ?? "no session was created");
  return reply.session_id;
}

/** How often a device in use says so again; the hub forgets it after 50 s. */
const PRESENCE_EVERY = 20_000;
let presenceBeat: number | undefined;

/** Tells the hub whether the user is at this device, and keeps saying so
 *  while they are. The hub notifies the devices in use. */
function reportPresence(): void {
  window.clearInterval(presenceBeat);
  const say = () => link?.send({ type: "presence", present: atDevice() });
  say();
  if (atDevice()) presenceBeat = window.setInterval(say, PRESENCE_EVERY);
}
onPresence(reportPresence);

/** A notice waits this long for the words of its session. */
const EXCERPT_WAIT = 2500;

/** Shows the hub's notice about a session, unless the user is looking at
 *  the session, or this is a phone and the push already carries it. The
 *  hub knows that a session wants a look and not what it says: the notice
 *  quotes the session where its machine answers in time. */
async function announce(message: Extract<HubToClient, { type: "notify" }>): Promise<void> {
  const id = message.session_id;
  if (looking(id) || (message.pushed && phone)) return;
  const target = targetOf(id);
  const said = await Promise.race([
    target ? ask(target, { kind: "excerpt", session_id: id }, "excerpt").then((reply) => reply.text) : "",
    new Promise<string>((resolve) => window.setTimeout(() => resolve(""), EXCERPT_WAIT)),
  ]).catch(() => "");
  // Read in the meantime, here or on another device: nothing to say.
  if (looking(id) || byId(hub.sessions, id)?.unread === false) return;
  const session = byId(hub.sessions, id);
  if (!session) return;
  const text = hub.pairing?.privateKey ? t.settings.noticeState[session.state] : message.text;
  void notify({ tag: id, title: session.title || message.title, body: said || text });
}

function discard(id: string): void {
  forget(id);
  dropPending(id);
  dismiss(id);
  closePane(id);
  closeSessionViews(id);
  clearFiles(id);
}

// A generated title often quotes the first prompt. Fetch it from the
// owning daemon after the index renders, newest first, in bounded batches.
const pendingTitles = new Set<string>();
let titleTimer: number | undefined;
let allTitles = false;
function scheduleTitles(id?: string) {
  if (id) pendingTitles.add(id);
  else allTitles = true;
  if (titleTimer !== undefined) return;
  titleTimer = window.setTimeout(() => {
    titleTimer = undefined;
    const owners = new Map(raw.bots.map((b) => [b.id, b.machine_id]));
    const work = new Map<string, Session[]>();
    for (const session of hub.sessions) {
      if (session.named || (!allTitles && !pendingTitles.has(session.id))) continue;
      const owner = owners.get(session.bot_id);
      if (!owner) continue;
      if (!work.has(owner)) work.set(owner, []);
      work.get(owner)!.push(session);
    }
    allTitles = false;
    pendingTitles.clear();
    for (const [machine, sessions] of work) void fetchTitles(machine, sessions, link);
  }, 100);
}

async function fetchTitles(machine: string, sessions: Session[], origin: typeof link) {
  const target = targetOfMachine(machine);
  if (!target || !byId(raw.machines, machine)?.online) return;
  sessions.sort((a, b) => b.updated_at - a.updated_at);
  for (let i = 0; i < sessions.length; i += 256) {
    const ids = sessions.slice(i, i + 256).map((session) => session.id);
    const found = await ask(target, { kind: "titles", ids }, "titles").catch(() => undefined);
    if (!found || link !== origin) return;
    const wanted = new Set(ids);
    setHub((draft) => {
      for (const session of draft.sessions) {
        if (!session.named && wanted.has(session.id) && found.titles[session.id]) {
          session.title = found.titles[session.id]!;
        }
      }
    });
    keepSoon();
  }
}

function receive(message: HubToClient): void {
  if (message.type === "device_approvals") {
    const previous = approvals()?.pending ?? [];
    for (const request of message.pending) {
      if (!previous.some((one) => one.challenge === request.challenge) && document.hidden) {
        void notify({ tag: request.challenge, title: "Weft", body: request.transfer ? t.pair.transferIncoming : t.pair.request });
      }
    }
    for (const old of previous) {
      if (!message.pending.some((one) => one.challenge === old.challenge)) dismiss(old.challenge);
    }
    setApprovals(message);
    return;
  }
  if ("request_id" in message) return requests.settle(message.request_id, message);
  if (message.type === "notify") return void announce(message);
  if (message.type === "error") return void setHubError(message.text);
  if (message.type === "snapshot" || message.type === "machine_changed") {
    const machines = message.type === "snapshot" ? message.machines : [message.machine];
    authorize(machines, message.type === "snapshot");
    const gone = new Set(machines.flatMap((machine) => Object.keys(machine.trash ?? {})));
    if (gone.size) for (const session of message.type === "snapshot" ? message.sessions : raw.sessions) {
      if (gone.has(session.id) || gone.has(session.bot_id) || gone.has(session.project_id)) {
        suspendSession(session.id);
        dismiss(session.id);
        closePane(session.id);
        closeSessionViews(session.id);
      }
    }
  }
  if (raw.pairing?.privateKey) {
    if (message.type === "snapshot") {
      const owners = new Map(message.bots.map((bot) => [bot.id, bot.machine_id]));
      const recycled = new Set(message.machines.flatMap((machine) => Object.keys(machine.trash)));
      resumePending(message.sessions.filter((s) => ![s.id, s.bot_id, s.project_id].some((id) => recycled.has(id))),
        (id) => targets.get(owners.get(id) ?? ""));
      const cached = new Map(raw.sessions.filter((s) => !s.named).map((s) => [s.id, s.title]));
      for (const session of message.sessions) if (!session.named) session.title = cached.get(session.id) ?? "";
      scheduleTitles();
    } else if (message.type === "machine_changed" && message.machine.online) {
      scheduleTitles();
    } else if (message.type === "session_changed" && !message.session.named) {
      const old = byId(raw.sessions, message.session.id);
      message.session.title = old && !old.named ? old.title : "";
      if (!old || old.state !== message.session.state) scheduleTitles(message.session.id);
    }
  }
  if (message.type === "snapshot") {
    preloadRecent((id) => {
      const session = byId(hub.sessions, id);
      return session && !session.archived && !session.needs_access ? targetOf(id) : undefined;
    });
  } else if (message.type === "session_changed") {
    const old = byId(raw.sessions, message.session.id);
    if (old && old.bot_id !== message.session.bot_id &&
        byId(raw.bots, old.bot_id)?.machine_id !== byId(raw.bots, message.session.bot_id)?.machine_id) {
      suspendSession(old.id);
    }
  }
  if (message.type === "machine_changed" || message.type === "session_changed" && !message.session.needs_access) {
    const current = link;
    const machine = message.type === "machine_changed" ? message.machine : undefined;
    const restored = machine && Object.keys(byId(raw.machines, machine.id)?.trash ?? {})
      .some((id) => !Object.hasOwn(machine.trash, id));
    const granted = message.type === "session_changed" && byId(raw.sessions, message.session.id)?.needs_access;
    if (restored || granted) window.setTimeout(() => {
      if (current && current === link) {
        resumePending(hub.sessions, (id) => {
          const bot = byId(hub.bots, id);
          return bot && targetOfMachine(bot.machine_id);
        });
      }
    }, 0);
  }
  if (message.type !== "release") keepSoon();
  if (message.type === "session_deleted") {
    forgetPictures(new Set([message.id]));
    discard(message.id);
  }
  if (message.type === "snapshot") {
    const purged = new Set(message.machines.flatMap((machine) => machine.purged ?? []));
    for (const session of message.sessions) purged.delete(session.id);
    forgetPictures(purged);
    const previous = new Set(raw.sessions.map((session) => session.id));
    for (const entry of outbox.list) previous.add(entry.sessionId);
    for (const id of previous) if (purged.has(id)) discard(id);
    void pruneSessions((id) => !purged.has(id));
  }
  // A session read on any device needs no notification on this one.
  if (message.type === "session_changed" && !message.session.unread) dismiss(message.session.id);
  setHub((draft) => {
    switch (message.type) {
      case "snapshot": {
        fill(draft, message);
        break;
      }
      case "machine_changed":
        upsertById(draft.machines, { ...message.machine, endpoint: message.machine.endpoint });
        break;
      case "project_changed":
        upsertById(draft.projects, message.project);
        break;
      case "project_deleted":
        removeById(draft.projects, message.id);
        break;
      case "bot_changed":
        upsertById(draft.bots, { ...message.bot, provider_id: message.bot.provider_id, env_id: message.bot.env_id,
          last_effort: message.bot.last_effort });
        break;
      case "bot_deleted":
        removeById(draft.bots, message.id);
        break;
      case "session_changed":
        upsertById(draft.sessions, message.session);
        break;
      case "session_deleted":
        removeById(draft.sessions, message.id);
        break;
      case "provider_changed":
        Object.assign(draft.provider, message.provider);
        break;
      case "release":
        draft.release = { version: message.version, page: message.page, apk: message.apk };
        break;
    }
  });
}
