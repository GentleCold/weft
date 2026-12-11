// Session content: the items of the sessions on screen, kept level with the
// daemons that own them. This module knows daemons and sessions by id only;
// state/hub.ts says where a session lives.

import { createStore, reconcile } from "solid-js";

import { createLink, type Link, type LinkStatus } from "../lib/link";
import type { ClientToDaemon, DaemonToClient, Item, SessionState, Usage } from "../proto";

/** An item as shown. `fresh` marks one that arrived live, so it animates in. */
export type ViewItem = Item & { fresh: boolean };

export interface SessionView {
  items: ViewItem[];
  state: SessionState;
  usage: Usage;
  /** False until the daemon has answered the first open. */
  loaded: boolean;
  /** The daemon's last complaint about this session, shown until the next prompt. */
  error: string;
}

/** Where a session lives. */
export interface Target {
  machineId: string;
  url: string;
  token: string;
}

interface ContentState {
  views: Record<string, SessionView>;
  /** Connection status per machine id. */
  daemons: Record<string, LinkStatus>;
}

export const [content, setContent] = createStore<ContentState>({ views: {}, daemons: {} });

interface Daemon {
  url: string;
  link: Link<ClientToDaemon>;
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
}

const daemons = new Map<string, Daemon>();
const tracks = new Map<string, Track>();
let frame = 0;

function track(sessionId: string): Track {
  let held = tracks.get(sessionId);
  if (!held) {
    held = { seq: 0, ords: new Map(), pending: new Map() };
    tracks.set(sessionId, held);
    setContent((draft) => {
      draft.views[sessionId] = { items: [], state: "idle", usage: { input: 0, output: 0 }, loaded: false, error: "" };
    });
  }
  return held;
}

/** Subscribes to a session. Its view fills in and then follows the daemon. */
export function watch(sessionId: string, target: Target): void {
  const held = track(sessionId);
  held.machineId = target.machineId;
  let daemon = daemons.get(target.machineId);
  if (daemon && daemon.url !== target.url) {
    daemon.link.close();
    daemon = undefined;
  }
  if (!daemon) {
    daemon = { url: target.url, link: connect(target) };
    daemons.set(target.machineId, daemon);
  } else {
    open(sessionId);
  }
}

export function unwatch(sessionId: string): void {
  const held = tracks.get(sessionId);
  if (!held?.machineId) return;
  send(sessionId, { type: "close", session_id: sessionId });
  held.machineId = undefined;
}

/** Starts a turn. False when the daemon cannot be reached right now. */
export function prompt(sessionId: string, text: string): boolean {
  setContent((draft) => {
    draft.views[sessionId].error = "";
  });
  return send(sessionId, { type: "prompt", session_id: sessionId, text });
}

export function interrupt(sessionId: string): void {
  send(sessionId, { type: "interrupt", session_id: sessionId });
}

/** Answers the permission request `itemId` with one of its options. */
export function answer(sessionId: string, itemId: string, optionId: string): void {
  send(sessionId, { type: "permission", session_id: sessionId, item_id: itemId, option_id: optionId });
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
  });
}

function connect(target: Target): Link<ClientToDaemon> {
  const { machineId } = target;
  return createLink<DaemonToClient, ClientToDaemon>({
    url: target.url,
    token: target.token,
    onMessage: receive,
    onStatus: (status) => {
      setContent((draft) => {
        draft.daemons[machineId] = status;
      });
      if (status !== "online") return;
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
    case "opened":
      if (!place(sessionId, held, message.items, false)) resync(sessionId, held);
      setStatus(sessionId, message.state, message.usage);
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

/** Puts items into the view by position. False when one would leave a gap. */
function place(sessionId: string, held: Track, items: Item[], fresh: boolean): boolean {
  flush(sessionId, held);
  let complete = true;
  setContent((draft) => {
    const shown = draft.views[sessionId].items;
    for (const item of items) {
      if (item.ord < shown.length) {
        const current = shown[item.ord];
        current.seq = item.seq;
        // Same kind: write only the fields that changed, so only what shows
        // them is redrawn.
        if (current.body.kind === item.body.kind) reconcile(item.body, null)(current.body);
        else current.body = item.body;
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
