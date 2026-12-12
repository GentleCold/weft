// Session content: the items of the sessions on screen, kept level with the
// daemons that own them. This module knows daemons and sessions by id only;
// state/hub.ts says where a session lives.

import { createStore, reconcile } from "solid-js";

import { createLink, type Link, type LinkStatus } from "../lib/link";
import { type Route, routeKey } from "../lib/route";
import { createRequests, type Requests } from "../lib/requests";
import type {
  ClientToDaemon,
  DaemonToClient,
  Item,
  Query,
  Queued,
  Reply,
  SessionState,
  SideNote,
  Usage,
} from "../proto";

/** An item as shown. `fresh` marks one that arrived live, so it animates in. */
export type ViewItem = Item & { fresh: boolean };

export interface SessionView {
  items: ViewItem[];
  state: SessionState;
  usage: Usage;
  /** Prompts sent during a turn, waiting for it to end. */
  queue: Queued[];
  /** What is typed in the message box and not sent, on whichever device. */
  draft: string;
  /** The side question asked with `/btw` and its answer, on whichever device. */
  side: SideNote | null;
  /** False until the daemon has answered the first open. */
  loaded: boolean;
  /** The daemon's last complaint about this session, shown until the next prompt. */
  error: string;
}

/** Where a session lives. */
export interface Target {
  machineId: string;
  route: Route;
  token: string;
}

interface ContentState {
  views: Record<string, SessionView>;
  /** Connection status per machine id. */
  daemons: Record<string, LinkStatus>;
  /** True for the machines this device reaches through the relay. */
  relayed: Record<string, boolean>;
}

export const [content, setContent] = createStore<ContentState>({ views: {}, daemons: {}, relayed: {} });

interface Daemon {
  /** The key of the route its link was opened with. */
  route: string;
  link: Link<ClientToDaemon>;
  requests: Requests<Reply>;
}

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
  draftTimer?: number;
}

/** A draft goes to the daemon this long after the last keystroke. */
const DRAFT_DELAY = 400;
/** Names this device in draft updates, so it knows the echo of its own typing. */
const DEVICE = `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;

const daemons = new Map<string, Daemon>();
const tracks = new Map<string, Track>();
let frame = 0;

function track(sessionId: string): Track {
  let held = tracks.get(sessionId);
  if (!held) {
    held = { seq: 0, ords: new Map(), pending: new Map(), unsentDraft: null };
    tracks.set(sessionId, held);
    setContent((draft) => {
      draft.views[sessionId] = {
        items: [],
        state: "idle",
        usage: { input: 0, output: 0 },
        queue: [],
        draft: "",
        side: null,
        loaded: false,
        error: "",
      };
    });
  }
  return held;
}

/** Subscribes to a session. Its view fills in and then follows the daemon. */
export function watch(sessionId: string, target: Target): void {
  const held = track(sessionId);
  held.machineId = target.machineId;
  let daemon = daemons.get(target.machineId);
  if (daemon && daemon.route !== routeKey(target.route)) {
    daemon.link.close();
    daemon = undefined;
  }
  if (!daemon) {
    const requests = createRequests<Reply>();
    daemon = { route: routeKey(target.route), link: connect(target, requests), requests };
    daemons.set(target.machineId, daemon);
  } else {
    open(sessionId);
  }
}

export function unwatch(sessionId: string): void {
  const held = tracks.get(sessionId);
  if (!held?.machineId) return;
  sendDraft(sessionId, held);
  send(sessionId, { type: "close", session_id: sessionId });
  held.machineId = undefined;
}

/** Keeps what is typed in a session's message box: here at once, and on the
 *  daemon shortly after, where the other devices get it from. */
export function setDraft(sessionId: string, text: string): void {
  const held = track(sessionId);
  setContent((draft) => {
    draft.views[sessionId].draft = text;
  });
  held.unsentDraft = text;
  window.clearTimeout(held.draftTimer);
  // An emptied box means the text was sent or dropped: say so right away.
  if (text) held.draftTimer = window.setTimeout(() => sendDraft(sessionId, held), DRAFT_DELAY);
  else sendDraft(sessionId, held);
}

/** Starts a turn, or queues the prompt behind the one that is running. False
 *  when the daemon cannot be reached right now. */
export function prompt(sessionId: string, text: string): boolean {
  setContent((draft) => {
    draft.views[sessionId].error = "";
  });
  return send(sessionId, { type: "prompt", session_id: sessionId, text });
}

/** Goes back to before the user's message `itemId`: that message and all
 *  after it leave the session, and the agent no longer knows of them. The
 *  daemon says so when it cannot. False when it cannot be reached right now. */
export function rewind(sessionId: string, itemId: string): boolean {
  setContent((draft) => {
    draft.views[sessionId].error = "";
  });
  return send(sessionId, { type: "rewind", session_id: sessionId, item_id: itemId });
}

export function interrupt(sessionId: string): void {
  send(sessionId, { type: "interrupt", session_id: sessionId });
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
  send(sessionId, { type: "unqueue", session_id: sessionId, id });
}

/** Sends a queued prompt at once, stopping the turn that is running. */
export function sendNow(sessionId: string, id: string): void {
  send(sessionId, { type: "send_now", session_id: sessionId, id });
}

/** Looks at the machine a session runs on. Resolves with the reply of kind
 *  `expect`; rejects with the daemon's complaint. */
export async function query<K extends Reply["kind"]>(
  sessionId: string,
  what: Query,
  expect: K,
): Promise<Extract<Reply, { kind: K }>> {
  const machineId = tracks.get(sessionId)?.machineId;
  const daemon = machineId ? daemons.get(machineId) : undefined;
  if (!daemon) throw new Error("offline");
  const reply = await daemon.requests.ask((request_id) =>
    daemon.link.send({ type: "request", request_id, session_id: sessionId, query: what }),
  );
  if (reply.kind === "failed") throw new Error(reply.text);
  if (reply.kind !== expect) throw new Error("unexpected reply");
  return reply as Extract<Reply, { kind: K }>;
}

/** Drops everything held for a session that no longer exists. */
export function forget(sessionId: string): void {
  unwatch(sessionId);
  tracks.delete(sessionId);
  setContent((draft) => {
    delete draft.views[sessionId];
  });
}

/** Closes every daemon connection and drops all content. */
export function closeAll(): void {
  for (const daemon of daemons.values()) daemon.link.close();
  daemons.clear();
  tracks.clear();
  setContent((draft) => {
    draft.views = {};
    draft.daemons = {};
    draft.relayed = {};
  });
}

function connect(target: Target, requests: Requests<Reply>): Link<ClientToDaemon> {
  const { machineId } = target;
  return createLink<DaemonToClient, ClientToDaemon>({
    route: () => target.route,
    token: target.token,
    onMessage: (message) => {
      if (message.type === "response") requests.settle(message.request_id, message.reply);
      else receive(message);
    },
    onStatus: (status, note) => {
      setContent((draft) => {
        draft.daemons[machineId] = status;
        if (status === "online") draft.relayed[machineId] = note.relayed ?? false;
      });
      if (status !== "online") return requests.abandon();
      for (const [sessionId, held] of tracks) {
        if (held.machineId === machineId) open(sessionId);
      }
    },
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
  if (send(sessionId, { type: "draft", session_id: sessionId, text, origin: DEVICE })) held.unsentDraft = null;
}

function showDraft(sessionId: string, text: string): void {
  setContent((draft) => {
    draft.views[sessionId].draft = text;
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

function open(sessionId: string): void {
  send(sessionId, { type: "open", session_id: sessionId, after: tracks.get(sessionId)?.seq ?? 0 });
}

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
      if (!place(sessionId, held, message.items, false)) resync(sessionId, held);
      setStatus(sessionId, message.state, message.usage);
      setQueue(sessionId, message.queue);
      // What was typed here while the daemon was out of reach is the newer text.
      if (held.unsentDraft !== null) sendDraft(sessionId, held);
      else showDraft(sessionId, message.draft);
      setSide(sessionId, message.side);
      break;
    case "side":
      setSide(sessionId, message.side);
      break;
    case "draft":
      if (message.origin === DEVICE) break;
      window.clearTimeout(held.draftTimer);
      held.unsentDraft = null;
      showDraft(sessionId, message.text);
      break;
    case "queue":
      setQueue(sessionId, message.queue);
      break;
    case "state":
      setStatus(sessionId, message.state, message.usage);
      break;
    case "error":
      setContent((draft) => {
        draft.views[sessionId].error = message.text;
      });
      break;
  }
}

/** Records what the daemon says the session is doing. It only says so once
 *  the view holds the session, so the view counts as loaded from then on. */
function setStatus(sessionId: string, state: SessionState, usage: Usage): void {
  setContent((draft) => {
    const view = draft.views[sessionId];
    view.state = state;
    Object.assign(view.usage, usage);
    view.loaded = true;
  });
}

function setQueue(sessionId: string, queue: Queued[]): void {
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
    }
  });
  return complete;
}

/** Drops the items from position `len` on: the session went back to before them. */
function cut(sessionId: string, held: Track, len: number): void {
  flush(sessionId, held);
  for (const [id, ord] of held.ords) if (ord >= len) held.ords.delete(id);
  setContent((draft) => {
    const shown = draft.views[sessionId].items;
    if (shown.length > len) shown.splice(len);
  });
}

/** The view and the daemon disagree: load the session again from the start. */
function resync(sessionId: string, held: Track): void {
  held.seq = 0;
  held.ords.clear();
  held.pending.clear();
  setContent((draft) => {
    draft.views[sessionId].items = [];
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
    }
  });
  held.pending.clear();
}
