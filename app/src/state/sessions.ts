// Session content: the items of the sessions on screen, kept level with the
// daemons that own them. This module knows daemons and sessions by id only;
// state/hub.ts says where a session lives. What was shown is kept on the
// device (lib/cache.ts): a session opens with what the device has and asks
// its daemon for what came after. A message goes through the outbox
// (outbox.ts), which holds it until the daemon is known to have it.

import { createSignal, createStore, reconcile, snapshot, untrack } from "solid-js";

import { pruneSessions, readSession, writeSession } from "../lib/cache";
import { createLink, type Link, type LinkStatus } from "../lib/link";
import { createRequests, type Requests } from "../lib/requests";
import type { Meeting } from "../lib/tunnel";
import { t } from "../strings";
import { dropPending, orderedFiles } from "./attachments";
import { hold, markPosted, outgoingOf, refused, release, type Outgoing } from "./outbox";
import type {
  Attachment,
  ClientToDaemon,
  DaemonToClient,
  Item,
  ItemBody,
  MachineQuery,
  Query,
  Queued,
  Reply,
  SessionState,
  Terminal,
  SideNote,
  Usage,
} from "../proto";

/** An item as shown. `fresh` marks one that arrived live, so it animates in. */
export type ViewItem = Item & { fresh: boolean };

/** The body of an item of kind `K`. */
export type Body<K extends ItemBody["kind"]> = Extract<ItemBody, { kind: K }>;

export interface SessionView {
  items: ViewItem[];
  /** Counts what was placed in the list or taken from it; text that streams
   *  into an item does not count. See `readAll`. */
  rev: number;
  state: SessionState;
  usage: Usage;
  defaultModel?: string | null;
  /** Prompts sent during a turn, waiting for it to end. */
  queue: Queued[];
  /** What is typed in the message box and not sent, on whichever device. */
  draft: string;
  draftFiles: Attachment[];
  conflict?: { text: string; attachments: Attachment[] };
  /** The side question asked with `/btw` and its answer, on whichever device. */
  side: SideNote | null;
  /** False until the view holds the session: as the device kept it, or as
   *  the daemon answered the first open. */
  loaded: boolean;
  /** The daemon's last complaint about this session, shown until the next prompt. */
  error: string;
}

/** Where a session lives. */
export interface Target {
  machineId: string;
  /** Where its machine listens in the relay. */
  meeting: Meeting;
}

interface ContentState {
  views: Record<string, SessionView>;
  terminals: Record<string, Terminal[]>;
  /** Connection status per machine id. */
  daemons: Record<string, LinkStatus>;
  /** How long each machine takes to answer, in ms, by machine id. */
  delays: Record<string, number>;
}

export const [content, setContent] = createStore<ContentState>({ views: {}, daemons: {}, delays: {}, terminals: {} });

/** Reads a session's whole list of items, for something that is made from
 *  all of them. Inside a computation it is done again when the list's `rev`
 *  moves, and follows nothing else: a long session has thousands of items,
 *  and following each one costs more than reading them all again. */
export function readAll<T>(sessionId: string, read: (items: readonly ViewItem[]) => T): T {
  void content.views[sessionId]?.rev;
  return untrack(() => read(content.views[sessionId]?.items ?? []));
}

interface Daemon {
  link: Link<ClientToDaemon>;
  requests: Requests<Reply>;
  online: boolean;
}

/** What a machine says of a terminal. */
export type TermMessage = Extract<DaemonToClient, { type: "term_output" | "term_exit" }>;

/** Who hears what a machine says of terminals, and that it is connected. */
export interface Beside {
  heard(machineId: string, message: TermMessage): void;
  online(machineId: string): void;
}

/** The terminals (terminals.ts), which follow shells on the same connections. */
let beside: Beside | undefined;

export function listen(to: Beside): void {
  beside = to;
}

/** Sends a machine a message that is about no session's content. False when
 *  the machine is not connected; the message is dropped. */
export function tell(target: Target, message: ClientToDaemon): boolean {
  return daemonAt(target).link.send(message);
}

const arrivals = new Set<() => void>();

/** How long a question waits for a machine that is not connected yet. */
const CONNECT_WAIT = 8000;

/** What is known about a session besides what is shown. */
interface Track {
  /** The machine the session is watched on, if it is. */
  machineId?: string;
  /** Highest item version held; a reopen asks for what came after it. */
  seq: number;
  /** Item id to position in the view. */
  ords: Map<string, number>;
  /** Streamed text not yet shown, by item position. */
  pending: Map<number, string>;
  /** The draft typed here that the daemon does not have yet, if any. */
  unsentDraft: string | null;
  blocked?: boolean;
  closing?: boolean;
  draftOrigin?: string;
  draftBase?: string;
  sendingDraft?: string;
  conflict?: { text: string; attachments: Attachment[] };
  draftTimer?: number;
  /** Settles once what the device kept of the session is in the view. */
  restored: Promise<void>;
  /** The positions whose items the device does not keep as they are shown. */
  unkept: Set<number>;
  keepTimer?: number;
}

/** What changed in a session is kept on the device this long after. */
const KEEP_DELAY = 1000;

/** A draft goes to the daemon this long after the last keystroke. */
const DRAFT_DELAY = 400;
/** Names this device in draft updates, so it knows the echo of its own typing. */
const DEVICE = `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
let draftSequence = 0;

const daemons = new Map<string, Daemon>();
const tracks = new Map<string, Track>();
let frame = 0;

function track(sessionId: string): Track {
  let held = tracks.get(sessionId);
  if (!held) {
    const made: Track = {
      seq: 0,
      ords: new Map(),
      pending: new Map(),
      unsentDraft: null,
      restored: readSession(sessionId).then((kept) => kept && restore(sessionId, made, kept)),
      unkept: new Set(),
    };
    tracks.set(sessionId, (held = made));
    setContent((draft) => {
      draft.views[sessionId] = {
        items: [],
        rev: 0,
        state: "idle",
        usage: { input: 0, cached: 0, output: 0 },
        queue: [],
        draft: "",
        draftFiles: [],
        side: null,
        loaded: false,
        error: "",
      };
    });
  }
  return held;
}

/** Subscribes to a session. Its view fills in and then follows the daemon. */
export function watch(sessionId: string, target: Target, blocked: boolean): void {
  const held = track(sessionId);
  held.machineId = target.machineId;
  held.blocked = blocked;
  held.closing = false;
  if (!daemons.has(target.machineId)) return void daemonAt(target);
  open(sessionId);
  arrived();
}

export function connectMachine(target: Target): void {
  daemonAt(target);
}

/** The connection to a machine, made when there is none. */
function daemonAt(target: Target): Daemon {
  let daemon = daemons.get(target.machineId);
  if (!daemon) {
    const made: Daemon = { link: undefined!, requests: createRequests<Reply>(), online: false };
    made.link = connect(target, made);
    daemons.set(target.machineId, (daemon = made));
  }
  return daemon;
}

const [extensionVersion, bumpExtensions] = createSignal(0);
export { extensionVersion };
export const invalidateExtensions = () => bumpExtensions((value) => value + 1);

function arrived(): void {
  for (const look of [...arrivals]) look();
}

function reached(find: () => Daemon | undefined): Promise<Daemon | undefined> {
  const current = find();
  if (current?.online) return Promise.resolve(current);
  return new Promise((resolve) => {
    const look = () => {
      const daemon = find();
      if (!daemon?.online) return;
      window.clearTimeout(timeout);
      arrivals.delete(look);
      resolve(daemon);
    };
    const timeout = window.setTimeout(() => {
      arrivals.delete(look);
      resolve(undefined);
    }, CONNECT_WAIT);
    arrivals.add(look);
  });
}

/** Asks a machine something that is about no session. Resolves with the
 *  reply of kind `expect`; rejects with the daemon's complaint, or when the
 *  machine cannot be reached. */
export async function ask<K extends Reply["kind"]>(
  target: Target,
  what: MachineQuery,
  expect: K,
): Promise<Extract<Reply, { kind: K }>> {
  const connection = daemonAt(target);
  const daemon = await reached(() => connection);
  if (!daemon) throw new Error("offline");
  const reply = await daemon.requests.ask((request_id) => daemon.link.send({ type: "ask", request_id, query: what }));
  return expected(reply, expect);
}

/** The reply as the kind that was asked for; throws the daemon's complaint. */
function expected<K extends Reply["kind"]>(reply: Reply, expect: K): Extract<Reply, { kind: K }> {
  if (reply.kind === "failed") throw new Error(reply.text);
  if (reply.kind !== expect) throw new Error("unexpected reply");
  return reply as Extract<Reply, { kind: K }>;
}

export function unwatch(sessionId: string): void {
  const held = tracks.get(sessionId);
  if (!held?.machineId) return;
  held.closing = true;
  sendDraft(sessionId, held);
  closeIfDone(sessionId, held);
}

function closeIfDone(sessionId: string, held: Track): void {
  if (!held.closing || !held.machineId || held.unsentDraft !== null) return;
  if (outgoingOf(sessionId).some((entry) => !entry.failed)) return;
  send(sessionId, { type: "close", session_id: sessionId });
  held.machineId = undefined;
}

/** Keeps what is typed in a session's message box: here at once, and on the
 *  daemon shortly after, where the other devices get it from. */
export function setDraft(sessionId: string, text: string): void {
  const held = track(sessionId);
  showDraft(sessionId, text, text ? undefined : []);
  held.unsentDraft = text;
  held.draftOrigin = `${DEVICE}:${++draftSequence}`;
  window.clearTimeout(held.draftTimer);
  // An emptied box means the text was sent or dropped: say so right away.
  if (text) held.draftTimer = window.setTimeout(() => sendDraft(sessionId, held), DRAFT_DELAY);
  else sendDraft(sessionId, held);
}

/** Starts a turn, or queues the prompt behind the one that is running, with
 *  the files the daemon was handed for it. The message is held until the
 *  daemon has it: while the machine is out of reach it waits, and goes out
 *  when the machine is back. */
export function prompt(sessionId: string, text: string, attachments: Attachment[] = [], insert = false): boolean {
  showError(sessionId, "");
  const machineId = tracks.get(sessionId)?.machineId;
  const online = !!machineId && !!daemons.get(machineId)?.online;
  const turn = insert ? currentTurn(sessionId) : undefined;
  if (insert && (!online || !turn)) {
    showError(sessionId, t.chat.stopOffline);
    return false;
  }
  const entry = hold(sessionId, text, attachments, !online, turn);
  if (!entry) {
    showError(sessionId, t.chat.storageFull);
    return false;
  }
  if (online && !post(entry)) {
    release(entry.key);
    showError(sessionId, insert ? t.chat.stopOffline : t.chat.queueOffline);
    return false;
  }
  return true;
}

export function resend(sessionId: string, key: string): void {
  if (tracks.get(sessionId)?.blocked) return;
  const entry = markPosted(key);
  showError(sessionId, entry ? "" : t.chat.storageFull);
  if (entry && !post(entry)) {
    refused(entry.key);
    showError(sessionId, t.chat.queueOffline);
  }
}

function post({ sessionId, key, text, attachments, interrupt_turn }: Outgoing): boolean {
  return send(sessionId, { type: "prompt", session_id: sessionId, text, attachments, key, interrupt_turn });
}

/** Goes back to before the user's message `itemId`: that message and all
 *  after it leave the session, and the agent no longer knows of them. The
 *  daemon says so when it cannot. False when it cannot be reached right now. */
export function rewind(sessionId: string, itemId: string): boolean {
  showError(sessionId, "");
  return send(sessionId, { type: "rewind", session_id: sessionId, item_id: itemId });
}

function currentTurn(sessionId: string): string | undefined {
  const items = content.views[sessionId]?.items ?? [];
  for (let at = items.length - 1; at >= 0; at--) {
    if (!items[at].parent && items[at].body.kind === "user") return items[at].id;
  }
}

export function interrupt(sessionId: string, next?: string): void {
  const turn = currentTurn(sessionId);
  const sent = turn && send(sessionId, { type: "interrupt", session_id: sessionId, turn, next });
  showError(sessionId, sent ? "" : t.chat.stopOffline);
}

/** Answers the permission request `itemId` with one of its options. */
export function answer(sessionId: string, itemId: string, optionId: string): void {
  send(sessionId, { type: "permission", session_id: sessionId, item_id: itemId, option_id: optionId });
}

/** Answers the question item `itemId`, one answer per question. No answers
 *  dismisses it. */
export function answerQuestion(sessionId: string, itemId: string, answers: string[]): void {
  send(sessionId, { type: "answer", session_id: sessionId, item_id: itemId, answers });
}

/** Asks `question` beside the session: a copy of the conversation answers it
 *  and the session never sees it. A session shows one side question at a
 *  time; a new one replaces the old. False when the daemon cannot be reached. */
export function askSide(sessionId: string, question: string): boolean {
  return send(sessionId, { type: "side", session_id: sessionId, text: question });
}

export function dismissSide(sessionId: string): void {
  send(sessionId, { type: "dismiss_side", session_id: sessionId });
}

/** Takes a prompt out of the queue. */
export function unqueue(sessionId: string, id: string): void {
  const sent = send(sessionId, { type: "unqueue", session_id: sessionId, id });
  showError(sessionId, sent ? "" : t.chat.queueOffline);
}

export function sendNext(sessionId: string, id: string, now: boolean): void {
  const sent = send(sessionId, { type: "send_next", session_id: sessionId, id, now, turn: currentTurn(sessionId) ?? null });
  showError(sessionId, sent ? "" : t.chat.queueOffline);
}

export async function editQueued(sessionId: string, previous: Queued, text: string, attachments: Attachment[]): Promise<boolean> {
  const daemon = daemons.get(tracks.get(sessionId)?.machineId ?? "");
  if (!daemon) throw new Error("offline");
  const reply = await daemon.requests.ask((request_id) => daemon.link.send({
    type: "edit_queued", session_id: sessionId, request_id, previous, text, attachments,
  }));
  return expected(reply, "queue_edited").saved;
}

export async function query<K extends Reply["kind"]>(
  sessionId: string,
  what: Query,
  expect: K,
): Promise<Extract<Reply, { kind: K }>> {
  const daemon = await reached(() => daemons.get(tracks.get(sessionId)?.machineId ?? ""));
  if (!daemon) throw new Error("offline");
  const reply = await daemon.requests.ask((request_id) =>
    daemon.link.send({ type: "request", request_id, session_id: sessionId, query: what }),
  );
  return expected(reply, expect);
}

export function reachable(sessionId: string): boolean {
  const machineId = tracks.get(sessionId)?.machineId;
  return !!machineId && content.daemons[machineId] === "online";
}

/** Drops everything held for a session that no longer exists. */
export function forget(sessionId: string): void {
  unwatch(sessionId);
  tracks.delete(sessionId);
  for (const { key } of outgoingOf(sessionId)) release(key);
  void pruneSessions((id) => id !== sessionId);
  setContent((draft) => {
    delete draft.views[sessionId];
  });
}

/** Closes every daemon connection and drops all content. */
export function closeAll(): void {
  for (const daemon of daemons.values()) daemon.link.close();
  daemons.clear();
  arrivals.clear();
  tracks.clear();
  setContent((draft) => {
    draft.views = {};
    draft.terminals = {};
    draft.daemons = {};
    draft.delays = {};
  });
}

function connect(target: Target, daemon: Daemon): Link<ClientToDaemon> {
  const { machineId } = target;
  return createLink<DaemonToClient, ClientToDaemon>({
    meeting: target.meeting,
    onMessage: (message) => {
      if (message.type === "response") daemon.requests.settle(message.request_id, message.reply);
      else if (message.type === "terminals") {
        setContent((draft) => { draft.terminals[machineId] = message.terminals; });
      } else if (message.type === "term_output" || message.type === "term_exit") beside?.heard(machineId, message);
      else receive(message);
    },
    onStatus: (status) => {
      setContent((draft) => {
        draft.daemons[machineId] = status;
      });
      daemon.online = status === "online";
      if (!daemon.online) return daemon.requests.abandon();
      arrived();
      for (const [sessionId, held] of tracks) {
        if (held.machineId === machineId) open(sessionId);
      }
      beside?.online(machineId);
    },
    onDelay: (ms) =>
      setContent((draft) => {
        draft.delays[machineId] = ms;
      }),
  });
}

function send(sessionId: string, message: ClientToDaemon): boolean {
  const machineId = tracks.get(sessionId)?.machineId;
  return (machineId && daemons.get(machineId)?.link.send(message)) || false;
}

/** Hands the daemon the draft typed here, if it does not have it yet. */
function sendDraft(sessionId: string, held: Track): void {
  window.clearTimeout(held.draftTimer);
  const text = held.unsentDraft;
  if (text === null) return;
  const attachments = orderedFiles(sessionId, text, content.views[sessionId]?.draftFiles ?? []);
  const { draftBase: base, draftOrigin: origin } = held;
  if (base === undefined || !origin || held.sendingDraft || held.conflict) return;
  if (attachments && send(sessionId, { type: "draft", session_id: sessionId, text, attachments, origin, base })) {
    held.sendingDraft = origin;
  }
}

function receiveDraft(
  sessionId: string, held: Track, origin: string, text: string, attachments: Attachment[], opened = false,
): void {
  const own = origin === held.sendingDraft;
  const unchanged = held.draftBase === undefined ? !text && !attachments.length : held.draftBase === origin;
  if (!opened && unchanged && !own) return;
  held.draftBase = origin;
  held.sendingDraft = undefined;
  if (origin === held.draftOrigin) {
    held.unsentDraft = null;
    held.draftOrigin = undefined;
    return;
  }
  if (held.unsentDraft !== null && (own || unchanged) && !held.conflict) {
    sendDraft(sessionId, held);
    return;
  }
  if (held.unsentDraft) {
    held.conflict = { text, attachments };
    setContent((state) => { state.views[sessionId].conflict = { text, attachments }; });
    return;
  }
  held.unsentDraft = null;
  held.draftOrigin = undefined;
  held.conflict = undefined;
  setContent((state) => { state.views[sessionId].conflict = undefined; });
  showDraft(sessionId, text, attachments);
}

export function resolveDraft(sessionId: string, local: boolean): void {
  const held = tracks.get(sessionId);
  if (!held?.conflict) return;
  const { text, attachments } = held.conflict;
  held.conflict = undefined;
  setContent((state) => { state.views[sessionId].conflict = undefined; });
  if (local) sendDraft(sessionId, held);
  else {
    held.unsentDraft = null;
    held.draftOrigin = undefined;
    dropPending(sessionId);
    showDraft(sessionId, text, attachments);
  }
}

export function draftsSynced(): boolean {
  return !Array.from(tracks.values()).some((held) => held.unsentDraft !== null);
}

export function resumeDraft(sessionId: string): void {
  const held = tracks.get(sessionId);
  if (held) sendDraft(sessionId, held);
}

function showDraft(sessionId: string, text: string, saved?: Attachment[]): void {
  const files = saved?.map((file, index) => ({ ...file, marker: file.marker || `【${file.name} · ${index + 1}】` }));
  if (files) text += files.filter((file) => !text.includes(file.marker)).map((file) => file.marker).join("");
  setContent((draft) => {
    draft.views[sessionId].draft = text;
    if (files) draft.views[sessionId].draftFiles = files;
  });
}

/** The daemon's complaint about a session, or none once the user acts again. */
function showError(sessionId: string, text: string): void {
  setContent((draft) => {
    draft.views[sessionId].error = text;
  });
}

function setSide(sessionId: string, side: SideNote | null): void {
  setContent((draft) => {
    const view = draft.views[sessionId];
    // The answer to the question on screen fills in; anything else replaces it.
    if (view.side && side?.question === view.side.question) Object.assign(view.side, side);
    else view.side = side;
  });
}

/** Asks the daemon for what the view does not hold, once what the device
 *  kept is in it. */
function open(sessionId: string): void {
  const held = tracks.get(sessionId);
  void held?.restored.then(() => {
    if (tracks.get(sessionId) === held) send(sessionId, { type: "open", session_id: sessionId, after: held.seq });
  });
}

/** Fills a view that holds nothing yet with what the device kept. */
function restore(sessionId: string, held: Track, kept: { seq: number; items: Item[] }): void {
  if (tracks.get(sessionId) !== held || held.seq > 0 || kept.items.length === 0) return;
  place(sessionId, held, kept.items, false);
  held.unkept.clear();
  held.seq = kept.seq;
  setContent((draft) => {
    draft.views[sessionId].loaded = true;
  });
}

/** Keeps a session on the device as it is shown, shortly after it changed. */
function keepSoon(sessionId: string, held: Track): void {
  held.keepTimer ??= window.setTimeout(() => keep(sessionId, held), KEEP_DELAY);
}

function keep(sessionId: string, held: Track): void {
  window.clearTimeout(held.keepTimer);
  held.keepTimer = undefined;
  const shown = content.views[sessionId]?.items;
  if (tracks.get(sessionId) !== held || !shown) return;
  // Text that waits for a frame counts in `seq` and is not shown yet.
  if (held.pending.size > 0) return keepSoon(sessionId, held);
  const changed = [...held.unkept]
    .filter((ord) => ord < shown.length)
    .map((ord) => {
      const { fresh: _, ...item } = snapshot(shown[ord]);
      return item;
    });
  held.unkept.clear();
  void writeSession(sessionId, held.seq, shown.length, changed);
}

/** Keeps every session now: the page may not live to see a timer. */
function keepAll(): void {
  for (const [sessionId, held] of tracks) if (held.keepTimer !== undefined) keep(sessionId, held);
}
window.addEventListener("pagehide", keepAll);
document.addEventListener("visibilitychange", () => document.visibilityState === "hidden" && keepAll());

function receive(message: DaemonToClient): void {
  if (!("session_id" in message) || !message.session_id) return;
  const sessionId = message.session_id;
  const held = tracks.get(sessionId);
  if (!held) return;
  switch (message.type) {
    case "append": {
      const ord = held.ords.get(message.item_id);
      if (ord === undefined) return resync(sessionId, held);
      held.seq = Math.max(held.seq, message.seq);
      held.pending.set(ord, (held.pending.get(ord) ?? "") + message.text);
      // Text arrives faster than the screen refreshes: show it once a frame.
      frame ||= requestAnimationFrame(flushAll);
      break;
    }
    case "upsert":
      if (!place(sessionId, held, [message.item], true)) resync(sessionId, held);
      break;
    case "cut":
      cut(sessionId, held, message.len);
      break;
    case "opened":
      // The session was rewound while this device was away.
      cut(sessionId, held, message.len);
      if (!place(sessionId, held, message.items, false)) return resync(sessionId, held);
      setStatus(sessionId, message.state, message.usage, message.default_model);
      setQueue(sessionId, message.queue);
      receiveDraft(sessionId, held, message.draft_origin, message.draft, message.draft_files, true);
      setSide(sessionId, message.side);
      for (const outgoing of outgoingOf(sessionId)) {
        if (held.ords.has(outgoing.key)) release(outgoing.key);
        else if (!outgoing.failed && outgoing.posted) refused(outgoing.key);
        else if (!held.blocked && !outgoing.failed) resend(sessionId, outgoing.key);
      }
      break;
    case "side":
      setSide(sessionId, message.side);
      break;
    case "draft":
      receiveDraft(sessionId, held, message.origin, message.text, message.attachments);
      break;
    case "queue":
      setQueue(sessionId, message.queue);
      break;
    case "state":
      setStatus(sessionId, message.state, message.usage, message.default_model);
      break;
    case "error": {
      showError(sessionId, message.text);
      if (message.key) refused(message.key);
      else held.sendingDraft = undefined;
      break;
    }
  }
  if (held.closing) closeIfDone(sessionId, held);
}

/** Records what the daemon says the session is doing. It only says so once
 *  the view holds the session, so the view counts as loaded from then on. */
function setStatus(sessionId: string, state: SessionState, usage: Usage, defaultModel: string | null): void {
  setContent((draft) => {
    const view = draft.views[sessionId];
    view.state = state;
    view.defaultModel = defaultModel;
    Object.assign(view.usage, usage);
    view.loaded = true;
  });
}

function setQueue(sessionId: string, queue: Queued[]): void {
  for (const queued of queue) release(queued.id);
  setContent((draft) => {
    reconcile(queue, "id")(draft.views[sessionId].queue);
  });
}

/** Puts items into the view by position. False when one would leave a gap. */
function place(sessionId: string, held: Track, items: Item[], fresh: boolean): boolean {
  flush(sessionId, held);
  let complete = true;
  setContent((draft) => {
    const shown = draft.views[sessionId].items;
    draft.views[sessionId].rev++;
    for (const item of items) {
      if (item.ord < shown.length) {
        const current = shown[item.ord];
        if (current.id !== item.id) {
          // Another item took this place after the session was rewound.
          held.ords.delete(current.id);
          shown[item.ord] = { ...item, fresh };
        } else {
          current.seq = item.seq;
          // Same kind: write only the fields that changed, so only what
          // shows them is redrawn.
          if (current.body.kind === item.body.kind) reconcile(item.body, null)(current.body);
          else current.body = item.body;
        }
      } else if (item.ord === shown.length) {
        shown.push({ ...item, fresh });
      } else {
        complete = false;
        break;
      }
      held.ords.set(item.id, item.ord);
      held.seq = Math.max(held.seq, item.seq);
      held.unkept.add(item.ord);
    }
  });
  // A message that is here under the key it was sent with has arrived.
  for (const item of items) if (item.body.kind === "user") release(item.id);
  keepSoon(sessionId, held);
  return complete;
}

/** Drops the items from position `len` on: the session went back to before them. */
function cut(sessionId: string, held: Track, len: number): void {
  flush(sessionId, held);
  for (const [id, ord] of held.ords) if (ord >= len) held.ords.delete(id);
  setContent((draft) => {
    const shown = draft.views[sessionId].items;
    if (shown.length <= len) return;
    shown.splice(len);
    draft.views[sessionId].rev++;
  });
  keepSoon(sessionId, held);
}

/** The view and the daemon disagree: load the session again from the start. */
function resync(sessionId: string, held: Track): void {
  held.seq = 0;
  held.ords.clear();
  held.pending.clear();
  held.unkept.clear();
  setContent((draft) => {
    draft.views[sessionId].items = [];
    draft.views[sessionId].rev++;
  });
  open(sessionId);
}

function flushAll(): void {
  frame = 0;
  for (const [sessionId, held] of tracks) flush(sessionId, held);
}

/** Shows the streamed text that has been waiting for a frame. */
function flush(sessionId: string, held: Track): void {
  if (held.pending.size === 0) return;
  setContent((draft) => {
    const shown = draft.views[sessionId].items;
    for (const [ord, text] of held.pending) {
      const body = shown[ord]?.body;
      if (body?.kind === "agent" || body?.kind === "thought") body.text += text;
      else if (body?.kind === "tool") body.output += text;
      held.unkept.add(ord);
    }
  });
  held.pending.clear();
  keepSoon(sessionId, held);
}
