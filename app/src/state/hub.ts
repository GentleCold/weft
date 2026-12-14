// The control plane: this device's pairing and the hub's view of machines,
// projects, bots, sessions and the provider. The hub sends a full snapshot on connect
// and changes after it, so this store is always a copy of the hub's state.
// The lists are kept on the device (lib/cache.ts), so the app starts with
// what it last knew while the hub is still on its way.

import { createSignal, createStore, snapshot, untrack } from "solid-js";

import { clearCache, pruneSessions, readLists, writeLists } from "../lib/cache";
import { phone } from "../lib/device";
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
  PermissionMode,
  Project,
  ProjectInput,
  ProviderView,
  Release,
  Session,
} from "../proto";
import { loadPairing, savePairing, type Pairing } from "./pairing";
import { dropPending } from "./attachments";
import { emptyOutbox } from "./outbox";
import { atDevice, onPresence } from "./presence";
import { ask, closeAll, forget, type Target } from "./sessions";
import { closePane, looking, select } from "./ui";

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
  /** Where the hub posts a notice when the user is at no device; "" for nowhere. */
  push: string;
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
    provider: { base_url: "", key_set: false },
    push: "",
    release: null,
  };
}

/** Back to knowing nothing about the hub, paired with `pairing`. */
function reset(pairing: Pairing | null): void {
  setHub((draft) => {
    const { provider, ...rest } = blank(pairing);
    Object.assign(draft, rest);
    Object.assign(draft.provider, provider);
  });
}

export const [hub, setHub] = createStore<HubState>(blank(loadPairing()));

let link: Link<ClientToHub> | undefined;
const requests = createRequests<HubToClient>();

/** Pairs this device with a hub and connects to it. */
export function pair(pairing: Pairing): void {
  leave();
  savePairing(pairing);
  reset(pairing);
  connect(pairing);
}

/** Keeps the release a hub named as it refused this device, so an app that
 *  is too old for the hub can offer it. */
export function keepRelease(release: Release | null | undefined): void {
  if (!release) return;
  setHub((draft) => {
    draft.release = release;
  });
}

/** Forgets the hub. */
export function unpair(): void {
  leave();
  savePairing(null);
  reset(null);
}

/** Drops the connection to the hub and what the device kept of it. */
function leave(): void {
  disconnect();
  window.clearTimeout(keepTimer);
  emptyOutbox();
  void clearCache();
}

/** Connects to the hub this device was paired with earlier, if any, and
 *  shows what the device kept of it until the hub has answered. */
export function resume(): void {
  const pairing = loadPairing();
  if (!pairing || link) return;
  connect(pairing);
  void readLists<Lists>().then((lists) => {
    if (!lists || !link || untrack(() => hub.loaded)) return;
    setHub((draft) => fill(draft, lists));
  });
}

/** What a snapshot of the hub holds. */
type Lists = Pick<HubState, "machines" | "projects" | "bots" | "sessions" | "provider" | "push">;

function fill(draft: HubState, lists: Lists): void {
  draft.machines = lists.machines;
  draft.projects = lists.projects;
  draft.bots = lists.bots;
  draft.sessions = lists.sessions;
  Object.assign(draft.provider, lists.provider);
  draft.push = lists.push;
  draft.loaded = true;
}

/** The lists are kept on the device this long after they changed. */
const KEEP_DELAY = 1000;
let keepTimer: number | undefined;

function keepSoon(): void {
  window.clearTimeout(keepTimer);
  keepTimer = window.setTimeout(() => {
    const { machines, projects, bots, sessions, provider, push } = snapshot(hub);
    void writeLists({ machines, projects, bots, sessions, provider, push } satisfies Lists);
  }, KEEP_DELAY);
}

/** Creates a project, or renames the one `project.id` names. A new one
 *  starts with copies of the bots of the project `botsFrom`, if any. */
export function saveProject(project: ProjectInput, botsFrom: string | null = null): void {
  link?.send({ type: "save_project", project, bots_from: botsFrom });
}

/** Deletes a project with its bots and their sessions. */
export function deleteProject(id: string): void {
  link?.send({ type: "delete_project", id });
}

export function saveBot(bot: BotInput): void {
  link?.send({ type: "save_bot", bot });
}

export function deleteBot(id: string): void {
  link?.send({ type: "delete_bot", id });
}

/** Creates a session in the directory of the bot's project; with
 *  `worktree`, in a new git worktree on that branch. Resolves with the id of
 *  the new session; rejects with the reason there is none. */
export function createSession(botId: string, worktree: string | null = null): Promise<string> {
  return sessionFrom((request_id) => ({ type: "create_session", request_id, bot_id: botId, worktree }));
}

/** Forks a session: a new one of the same bot that begins with a copy of
 *  the conversation as it stands. Resolves with the id of the fork; rejects
 *  with the reason there is none. */
export function forkSession(id: string): Promise<string> {
  return sessionFrom((request_id) => ({ type: "fork_session", request_id, id }));
}

/** Opens a conversation the bot's CLI keeps by itself as a session of the
 *  bot, which begins with a copy of it. Resolves with the id of the
 *  session; rejects with the reason there is none. */
export function importSession(botId: string, cliSession: string, title: string): Promise<string> {
  return sessionFrom((request_id) => ({
    type: "import_session",
    request_id,
    bot_id: botId,
    cli_session: cliSession,
    title,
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
  change(id, { title }, { type: "rename_session", id, title });
}

/** What a bot or a session may do unasked, from the least to the most. */
export const PERMISSIONS: PermissionMode[] = ["ask", "auto", "full"];

/** Sets the model, the effort and the permission of a session's next
 *  turns; `null` is its bot's. */
export function tuneSession(id: string, tune: Pick<Session, "model" | "effort" | "permission">): void {
  change(id, tune, { type: "tune_session", id, ...tune });
}

/** Pins or archives a session, or takes that back. */
export function setSession(id: string, mark: { pinned?: boolean; archived?: boolean }): void {
  change(id, mark, { type: "set_session", id, pinned: mark.pinned ?? null, archived: mark.archived ?? null });
}

export function deleteSession(id: string): void {
  link?.send({ type: "delete_session", id });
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

/** `apiKey: null` keeps the key the hub already has. */
export function setProvider(baseUrl: string, apiKey: string | null): void {
  link?.send({ type: "set_provider", base_url: baseUrl, api_key: apiKey });
}

/** Sets the push address; an empty one turns the push off. */
export function setPush(url: string): void {
  link?.send({ type: "set_push", url });
}

/** Posts a test notice to the push address. Rejects with what went wrong. */
export async function testPush(): Promise<void> {
  const reply = await request((request_id) => ({ type: "test_push", request_id }), "push_tested");
  if (reply.error) throw new Error(reply.error);
}

/** A code that lets one more device join this hub, and the QR code that
 *  says the same, one string of 0 and 1 per row. Rejects with the reason
 *  there is none. */
export async function newPairing(): Promise<{ code: string; qr: string[]; seconds: number }> {
  const reply = await request((request_id) => ({ type: "new_pairing", request_id }), "pairing_code");
  if (reply.error) throw new Error(reply.error);
  return reply;
}

/** The models the provider lists. Rejects with the hub's error text. */
export async function listModels(): Promise<string[]> {
  const reply = await request((request_id) => ({ type: "list_models", request_id }), "models");
  if (reply.error) throw new Error(reply.error);
  setModels(reply.models);
  return reply.models;
}

/** The provider's models as last read; empty until then. */
export const [models, setModels] = createSignal<string[]>([]);
let modelsAsked = false;

/** Reads the provider's models once, for whoever only wants them at hand. */
export function wantModels(): void {
  if (modelsAsked || !untrack(() => hub.provider.key_set)) return;
  modelsAsked = true;
  listModels().catch(() => (modelsAsked = false));
}

/** The project a bot belongs to. */
export function projectOf(bot: Bot | undefined): Project | undefined {
  return byId(hub.projects, bot?.project_id);
}

/** The machine a bot runs on: its project's. */
export function machineOf(bot: Bot | undefined): Machine | undefined {
  return byId(hub.machines, projectOf(bot)?.machine_id);
}

/** Where a machine listens, once this device is paired. */
export function targetOfMachine(machineId: string): Target | undefined {
  if (!hub.pairing) return undefined;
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
    onMessage: receive,
    onStatus: (status, note) => {
      if (status === "online") reportPresence();
      else requests.abandon();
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
  const reply = await requests.ask((id) => link?.send(make(id)) ?? false);
  if (reply.type !== expect) throw new Error("unexpected reply");
  return reply as Extract<HubToClient, { type: K }>;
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
  void notify({ tag: id, title: message.title, body: said || message.text, onClick: () => select(id) });
}

function receive(message: HubToClient): void {
  if ("request_id" in message) return requests.settle(message.request_id, message);
  if (message.type === "notify") return void announce(message);
  if (message.type !== "release") keepSoon();
  if (message.type === "session_deleted") {
    forget(message.id);
    dropPending(message.id);
    dismiss(message.id);
    closePane(message.id);
  }
  // A session read on any device needs no notification on this one.
  if (message.type === "session_changed" && !message.session.unread) dismiss(message.session.id);
  setHub((draft) => {
    switch (message.type) {
      case "snapshot": {
        fill(draft, message);
        // Sessions deleted while this device was away are not kept either.
        const listed = new Set(message.sessions.map((session) => session.id));
        void pruneSessions((id) => listed.has(id));
        break;
      }
      case "machine_changed":
        upsertById(draft.machines, message.machine);
        break;
      case "project_changed":
        upsertById(draft.projects, message.project);
        break;
      case "project_deleted":
        removeById(draft.projects, message.id);
        break;
      case "bot_changed":
        upsertById(draft.bots, message.bot);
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
      case "push_changed":
        draft.push = message.push;
        break;
      case "release":
        draft.release = { version: message.version, page: message.page, apk: message.apk };
        break;
    }
  });
}
