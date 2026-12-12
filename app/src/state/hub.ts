// The control plane: this device's pairing and the hub's view of machines,
// bots, sessions and the provider. The hub sends a full snapshot on connect
// and changes after it, so this store is always a copy of the hub's state.

import { createStore } from "solid-js";

import { phone } from "../lib/device";
import { createLink, type Link, type LinkStatus } from "../lib/link";
import { byId, removeById, upsertById } from "../lib/list";
import { dismiss, notify } from "../lib/notify";
import { createRequests } from "../lib/requests";
import { HUB_NODE, type Meeting, roomOf } from "../lib/tunnel";
import type { Bot, BotInput, ClientToHub, HubToClient, Machine, ProviderView, Session } from "../proto";
import { loadPairing, savePairing, type Pairing } from "./pairing";
import { atDevice, onPresence } from "./presence";
import { closeAll, forget, type Target } from "./sessions";
import { closePane, looking, select } from "./ui";

interface HubState {
  /** Null until this device has been paired with a hub. */
  pairing: Pairing | null;
  status: LinkStatus;
  /** Why the hub refused, when `status` is "rejected". */
  reason: string;
  /** The hub's version; "" until it has answered. */
  version: string;
  /** True once the first snapshot has arrived. */
  loaded: boolean;
  machines: Machine[];
  bots: Bot[];
  sessions: Session[];
  provider: ProviderView;
  /** Where the hub posts a notice when the user is at no device; "" for nowhere. */
  push: string;
  /** The newest release of Weft, once the hub has learnt of it. */
  release: { version: string; page: string; apk: string } | null;
}

function blank(pairing: Pairing | null): HubState {
  return {
    pairing,
    status: "offline",
    reason: "",
    version: "",
    loaded: false,
    machines: [],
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
  disconnect();
  savePairing(pairing);
  reset(pairing);
  connect(pairing);
}

/** Forgets the hub. */
export function unpair(): void {
  disconnect();
  savePairing(null);
  reset(null);
}

/** Connects to the hub this device was paired with earlier, if any. */
export function resume(): void {
  const pairing = loadPairing();
  if (pairing && !link) connect(pairing);
}

export function saveBot(bot: BotInput): void {
  link?.send({ type: "save_bot", bot });
}

export function deleteBot(id: string): void {
  link?.send({ type: "delete_bot", id });
}

/** Creates a session in the bot's directory, or in `cwd`; with `worktree`,
 *  in a new git worktree on that branch. Resolves with the id of the new
 *  session; rejects with the reason there is none. */
export function createSession(botId: string, where: { cwd?: string; worktree?: string | null } = {}): Promise<string> {
  return sessionFrom((request_id) => ({
    type: "create_session",
    request_id,
    bot_id: botId,
    cwd: where.cwd || null,
    worktree: where.worktree ?? null,
  }));
}

/** Forks a session: a new one of the same bot that begins with a copy of
 *  the conversation as it stands. Resolves with the id of the fork; rejects
 *  with the reason there is none. */
export function forkSession(id: string): Promise<string> {
  return sessionFrom((request_id) => ({ type: "fork_session", request_id, id }));
}

export function renameSession(id: string, title: string): void {
  link?.send({ type: "rename_session", id, title });
}

export function deleteSession(id: string): void {
  link?.send({ type: "delete_session", id });
}

export function markRead(id: string): void {
  link?.send({ type: "mark_read", id });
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
  return reply.models;
}

/** The machine a bot runs on. */
export function machineOf(bot: Bot | undefined): Machine | undefined {
  return byId(hub.machines, bot?.machine_id);
}

/** Where a session's content lives, once the hub's state is known. */
export function targetOf(sessionId: string): Target | undefined {
  const session = byId(hub.sessions, sessionId);
  const machine = machineOf(byId(hub.bots, session?.bot_id));
  if (!machine || !hub.pairing) return undefined;
  return { machineId: machine.id, meeting: meetingOf(hub.pairing, machine.id) };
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
      });
    },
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

/** Shows the hub's notice about a session, unless the user is looking at
 *  the session, or this is a phone and the push already carries it. */
function announce(message: Extract<HubToClient, { type: "notify" }>): void {
  const id = message.session_id;
  if (looking(id) || (message.pushed && phone)) return;
  void notify({ tag: id, title: message.title, body: message.text, onClick: () => select(id) });
}

function receive(message: HubToClient): void {
  if ("request_id" in message) return requests.settle(message.request_id, message);
  if (message.type === "notify") return announce(message);
  if (message.type === "session_deleted") {
    forget(message.id);
    dismiss(message.id);
    closePane(message.id);
  }
  // A session read on any device needs no notification on this one.
  if (message.type === "session_changed" && !message.session.unread) dismiss(message.session.id);
  setHub((draft) => {
    switch (message.type) {
      case "snapshot":
        draft.machines = message.machines;
        draft.bots = message.bots;
        draft.sessions = message.sessions;
        Object.assign(draft.provider, message.provider);
        draft.push = message.push;
        draft.loaded = true;
        break;
      case "machine_changed":
        upsertById(draft.machines, message.machine);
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
