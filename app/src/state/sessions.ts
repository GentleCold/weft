// Session content: the items of the sessions on screen, kept level with the
// daemons that own them. This module knows daemons and sessions by id only;
// state/hub.ts says where a session lives. What was shown is kept on the
// device (lib/cache.ts): a session opens with what the device has and asks
// its daemon for what came after. A message goes through the outbox
// (outbox.ts), which holds it until the daemon is known to have it.

import { createSignal, createStore, reconcile, snapshot, untrack } from "solid-js";

import {
  type CacheWrite, type Restored, acceptHistory, asset, onClearDownloads, readSession, recentSessions, rejectHistory,
  saveReplay, writeSession,
} from "../lib/cache";
import { needsReply, startsTurn, StepIndex } from "../lib/steps";
import { lowerBound } from "../lib/list";
import { Frames, History, itemSize, messageSize, queueSize, streamOf } from "../lib/history";
import { createLink, type Link, type LinkStatus } from "../lib/link";
import { Uplink } from "../lib/uplink";
import { transmit, type TextCommand } from "../lib/commands";
import { createRequests, type Requests } from "../lib/requests";
import type { Meeting } from "../lib/tunnel";
import { t } from "../strings";
import { uploadId } from "../lib/paths";
import { hasNoteDrafts } from "./noteDraft";
import { clearAnswers, keepAnswers, prepareAnswer } from "./answers";
import { clearFiles } from "./files";
import {
  editsSaved, readEdits, removeEdit, savedCopies, saveEdit, selectCopy, takeEdit, type Edit, type UploadRef,
} from "./edits";
import { dropPending, filesIn, keepReferenced, moveDraft, orderedFiles, reconcileDraftFiles, restoreLocal, restoreWaiting } from "./attachments";
import {
  hold, markPosted, messageCopy, planPost, outbox, outgoingOf, receiptKeys, refreshUploads, refused, release,
  restoreUploads, type CrossReference,
} from "./outbox";
import { PROMPT_LIMIT } from "../proto";
import type {
  Attachment,
  Cli,
  ClientToDaemon,
  DaemonToClient,
  FileSelection,
  ForkPrefix,
  Item,
  ItemBody,
  MachineQuery,
  NoteEdit,
  NextWake,
  Schedule,
  Query,
  PromptIntent,
  SendMode,
  Queued,
  Reply,
  Session,
  SessionState,
  ThreadRevision,
  RunLocation,
  Terminal,
  SideNote,
  Usage,
  UserResponse,
} from "../proto";

/** An item as shown. `fresh` marks one that arrived live, so it animates in. */
export type ViewItem = Item & { fresh: boolean };

/** The body of an item of kind `K`. */
export type Body<K extends ItemBody["kind"]> = Extract<ItemBody, { kind: K }>;

export interface SessionView {
  runId?: string;
  historyEnd?: number;
  timeline?: { id: string; runs: RunLocation[] };
  preview?: ViewItem[];
  /** Latest requests, independent of transcript catch-up and pagination. */
  attention?: ViewItem[];
  controlsReady?: boolean;
  hiddenFiles?: FileSelection;
  blocking?: number | null;
  through?: number;
  items: ViewItem[];
  /** Positions of top-level prompts, independent of tool and token updates. */
  turns: number[];
  /** Counts what was placed in the list or taken from it; text that streams
   *  into an item does not count. See `readAll`. */
  rev: number;
  /** Native questions stay reachable even outside the rendered page. */
  unanswered: number[];
  submitting: string[];
  state: SessionState;
  usage: Usage;
  defaultModel?: string | null;
  activeModel?: string | null;
  commands?: import("../proto").Choice[];
  commandRun?: string;
  extensionVersion?: number;
  switchingExtension?: boolean;
  /** Prompts sent during a turn, waiting for it to end. */
  queue: Queued[];
  /** A receipt can overtake the matching transcript or queue row. */
  confirmed?: { key: string; text: string }[];
  /** What is typed in the message box and not sent, on whichever device. */
  draft: string;
  remoteDraft?: number;
  pendingDraft?: boolean;
  deliveryError?: boolean;
  draftFiles: Attachment[];
  conflict?: { text: string; attachments: Attachment[]; moved?: boolean };
  /** The side question asked with `/btw` and its answer, on whichever device. */
  side: (SideNote & { revision: string }) | null;
  /** False until the view holds the session: as the device kept it, or as
   *  the daemon answered the first open. */
  loaded: boolean;
  /** Cached content can be read while the open request is outstanding. */
  syncing: boolean;
  syncError?: string;
  /** The daemon's last complaint about this session, shown until the next prompt. */
  error: string;
}

/** Where a session lives. */
export interface Target {
  machineId: string;
  online: boolean;
  /** Where its machine listens in the relay. */
  meeting: Meeting;
  /** An expired cloud target must never be used to reopen a tunnel. */
  valid?: () => boolean;
  linkThreads?: (prompt: string, selections: CrossReference[]) => Promise<string | undefined>;
}

interface ContentState {
  wakes: Record<string, Record<string, NextWake>>;
  notes: Record<string, number>;
  views: Record<string, SessionView>;
  terminals: Record<string, Terminal[]>;
  /** Connection status per machine id. */
  daemons: Record<string, LinkStatus>;
  rejections: Record<string, string>;
  /** How long each machine takes to answer, in ms, by machine id. */
  delays: Record<string, number>;
}

export const [content, setContent] = createStore<ContentState>({
  notes: {}, wakes: {}, views: {}, daemons: {}, rejections: {}, delays: {}, terminals: {},
});

/** Reads a session's whole list of items, for something that is made from
 *  all of them. Inside a computation it is done again when the list's `rev`
 *  moves, and follows nothing else: a long session has thousands of items,
 *  and following each one costs more than reading them all again. */
export function readAll<T>(sessionId: string, read: (items: readonly ViewItem[]) => T): T {
  void content.views[sessionId]?.rev;
  return untrack(() => read(content.views[sessionId]?.items ?? []));
}

interface Daemon {
  linkThreads: Target["linkThreads"];
  uplink: Uplink;
  commands: ReturnType<typeof commandLanes>;
  /** Owned by this connection, not by the tab that started a prompt. */
  posting: Set<string>;
  frames: Frames;
  streams: Set<number>;
  link: Link<ClientToDaemon>;
  requests: Requests<Reply>;
  online: boolean;
  refused?: string;
}

/** What a machine says of a terminal. */
export type TermMessage = Extract<DaemonToClient, { type: "term_output" | "term_exit" | "term_input_rejected" }>;

/** Who hears what a machine says of terminals, and that it is connected. */
export interface Beside {
  following(machineId: string): boolean;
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
  return daemonAt(target)?.link.send(archiveGuard(message)) ?? false;
}

function archiveGuard<T extends ClientToDaemon>(message: T): T {
  if (!("session_id" in message) || message.type === "open" || message.type === "close" ||
    message.type === "prompt" || message.archive_seen !== undefined) return message;
  return { ...message, archive_seen: archiveThrough };
}

function sendCommand(daemon: Daemon, message: ClientToDaemon): boolean {
  return daemon.link.send(archiveGuard(message));
}

function transmitCommand(daemon: Daemon, message: TextCommand, valid: () => boolean,
  commit?: () => Promise<boolean>): Promise<boolean> {
  return transmit(daemon, archiveGuard(message), valid, commit);
}

// A large paste is assembled before the first byte reaches the shell.
// The same connection must still own this screen when the last part leaves.
export function terminalInput(machine: string, message: Extract<TextCommand, { type: "term_input" }>,
  current: () => boolean): Promise<boolean> {
  const daemon = daemons.get(machine);
  if (!daemon?.online) return Promise.resolve(false);
  const connection = daemon.commands;
  return transmitCommand(daemon, message, () => daemon.online && daemon.commands === connection && current());
}

const arrivals = new Set<() => void>();

/** How long a question waits for a machine that is not connected yet. */
const CONNECT_WAIT = 8000;

type ExtensionList = Extract<Reply, { kind: "extensions" }>;
const EXTENSION_TTL = 5000;
type PreviewSource = "pairing" | "cache" | "live";

/** What is known about a session besides what is shown. */
interface Track {
  runId?: string;
  forkedFrom?: string;
  effort?: Session["effort"];
  extensions?: { until: number; reply: Promise<ExtensionList> };
  sidePending?: boolean;
  requestsInFlight: number;
  memory?: Promise<Extract<Reply, { kind: "memory" }>>;
  refreshOnConnect?: boolean;
  /** Do not advance the cache cursor before the snapshot arrives, even if
   *  a failed subscription still has updates in flight. */
  awaiting?: boolean;
  /** Keep the sender's last observation across a disconnect. Only live
   * control state can authorize an interrupt or submit a native reply. */
  observed?: { turn: string | null; busy: boolean };
  /** Last status stream on this connection. Forms require the current stream. */
  control?: number;
  forms?: Map<number, Item>;
  /** Acknowledgements precede the first draft, independently of replay. */
  checking?: Set<string>;
  moreReceipts?: string[];
  remoteFiles?: Attachment[];
  uploads?: { items: Item[]; len: number };
  /** Includes a pending open. Cleared on failure, disconnect or explicit close. */
  subscribed?: boolean;
  /** Explicit visit waiting on disk or the machine handshake. */
  requested?: boolean;
  /** A closed pane with local work follows only receipts and the draft. */
  delivering?: Set<string>;
  deliveryDraft?: boolean;
  retryTimer?: number;
  failures?: number;
  needsCache?: boolean;
  stream?: number;
  recovering?: boolean;
  reopened?: number;
  model?: { expires: number; result: Promise<string | null> };
  history?: History;
  preview?: { source: PreviewSource; rows: Item[] };
  checkpoint?: number;
  /** Kept across unwatch so moving a session cannot reuse another machine’s cursor. */
  owner?: string;
  moving?: boolean;
  resumeFiles?: boolean;
  /** The machine the session is watched on, if it is. */
  machineId?: string;
  /** Highest item version held; a reopen asks for what came after it. */
  seq: number;
  /** Item id to position in the view. */
  ords: Map<string, number>;
  steps: StepIndex;
  /** Streamed text not yet shown, by item position. */
  pending: Map<number, { text: string; seq: number }>;
  /** The draft typed here that the daemon does not have yet, if any. */
  unsentDraft: string | null;
  blocked?: boolean;
  closing?: boolean;
  editOwner?: string;
  editTimer?: number;
  draftOrigin?: string;
  draftBase?: string;
  sharedDraft?: boolean;
  writing?: Promise<void>;
  posting?: Promise<void>;
  sendingDraft?: string;
  reserving?: string[];
  draftSettled?: () => void;
  conflict?: { text: string; attachments: Attachment[]; moved?: boolean };
  draftTimer?: number;
  /** Settles once what the device kept of the session is in the view. */
  restored: Promise<void>;
  /** One disk deadline per restore, shared by warm and foreground visits. */
  ready?: Promise<void>;
  /** Immutable wire rows, replaced on edit. Never walk the reactive
   * transcript to snapshot a long suffix already received as plain data. */
  unkept: Map<number, Item>;
  cached?: number;
  queued?: Map<string, Queued>;
  retained?: Map<string, Queued>;
  queueBytes?: number;
  formBytes?: number;
  sideBytes?: number;
  saving?: boolean;
  sizes: number[];
  /** Reserve space while a background read from disk is in flight. */
  estimate?: number;
  bytes: number;
  keepTimer?: number;
}

/** What changed in a session is kept on the device this long after. */
const KEEP_DELAY = 1000;

/** A draft goes to the daemon this long after the last keystroke. */
const DRAFT_DELAY = 400;
/** Names this device in draft updates, so it knows the echo of its own typing. */
const DEVICE = `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
let draftSequence = 0;
let streamSequence = 0;

const commandLanes = () => ({ bulk: new Uplink(), interactive: new Uplink() });
const daemons = new Map<string, Daemon>();
const tracks = new Map<string, Track>();
// Reuse the foreground tunnel and its live stream. This never mounts a pane
// or tells the Hub that the user read an off-screen message.
const WARM_LIMIT = 20;
const WARM_BYTES = 112 << 20;
const WARM_OPENS = 2;
const RECEIPT_LIMIT = 512;
const warm = new Set<string>();
const previews = new Map<string, { owner: string; rows?: Item[] }>();
let preload: number | undefined;
let frame = 0;

function track(sessionId: string): Track {
  let held = tracks.get(sessionId);
  if (!held) {
    const made: Track = {
      seq: 0,
      requestsInFlight: 0,
      awaiting: true,
      ords: new Map(),
      steps: new StepIndex(),
      pending: new Map(),
      unsentDraft: null,
      restored: Promise.resolve(),
      unkept: new Map(),
      bytes: 0,
      sizes: [],
    };
    tracks.set(sessionId, (held = made));
    setContent((draft) => {
      draft.views[sessionId] = {
        items: [],
        turns: [],
        rev: 0,
        unanswered: [],
        submitting: [],
        state: "idle",
        usage: { input: 0, cached: 0, output: 0 },
        queue: [],
        draft: "",
        draftFiles: [],
        side: null,
        loaded: false,
        syncing: false,
        error: "",
      };
    });
  }
  return held;
}

/** Subscribes to a session. Its view fills in and then follows the daemon. */
export function watch(sessionId: string, target: Target | { machineId: string }, blocked: boolean,
  route?: Pick<Session, "effort" | "run_id" | "forked_from">): void {
  if ("valid" in target && target.valid && !target.valid()) return;
  const held = track(sessionId);
  if (route) {
    held.effort = route.effort;
    held.forkedFrom = route.forked_from ?? undefined;
    if (held.runId && held.runId !== route.run_id) {
      invalidatePreview(sessionId);
      refreshContext(sessionId, true);
    }
    held.runId = route.run_id;
  }
  warm.delete(sessionId);
  if (held.delivering) unsubscribe(sessionId, held);
  if (held.failures) {
    held.failures = 0;
    setContent((draft) => { delete draft.views[sessionId].deliveryError; });
  }
  const load = held.owner !== target.machineId || held.needsCache;
  if (held.owner !== target.machineId) {
    const before = held.editOwner ?? held.owner;
    if (before && before !== target.machineId) {
      unsubscribe(sessionId, held);
      refreshContext(sessionId, true);
      resetHistory(sessionId, held);
      clearFiles(sessionId);
      moveDraft(sessionId, held.unsentDraft, content.views[sessionId]?.draftFiles ?? []);
      held.moving = !!held.unsentDraft;
      held.resumeFiles = held.moving;
      held.editOwner = held.moving ? before : undefined;
      held.conflict = undefined;
      held.draftBase = held.sendingDraft = undefined;
      held.sharedDraft = false;
      setContent((draft) => {
        const view = draft.views[sessionId];
        view.queue = [];
        view.side = null;
        view.conflict = undefined;
        view.draftFiles = [];
        if (held.unsentDraft === null) view.draft = "";
      });
    }
    held.owner = target.machineId;
    if (held.editOwner === target.machineId) {
      held.editOwner = undefined;
      held.moving = false;
    }
  }
  if (load) {
    held.needsCache = false;
    const saved = readSession(sessionId, target.machineId, (items) => showPreview(sessionId, held, items),
      () => tracks.get(sessionId) === held && held.restored === restored && held.owner === target.machineId &&
        canRestore(held),
      (bytes) => {
        held.estimate = bytes;
        if (warm.has(sessionId)) trimWarm();
      });
    const restored = saved.then((kept) => {
      if (held.restored !== restored || tracks.get(sessionId) !== held) return;
      held.estimate = undefined;
      if (kept) restore(sessionId, held, kept);
      if (warm.has(sessionId)) trimWarm();
    });
    held.restored = restored;
    held.ready = undefined;
  }
  held.machineId = target.machineId;
  if (blocked) invalidatePreview(sessionId);
  const page = previews.get(sessionId);
  if (page?.rows && page.owner === target.machineId) {
    previews.delete(sessionId);
    showPreview(sessionId, held, page.rows, "pairing");
  }
  const granted = held.blocked && !blocked;
  held.blocked = blocked;
  held.closing = false;
  if (!held.subscribed && held.awaiting) {
    held.requested = "meeting" in target && target.online && !blocked;
    setContent((draft) => { draft.views[sessionId].syncing = !("meeting" in target) || target.online; });
  }
  if (!("meeting" in target)) return;
  const daemon = daemonAt(target);
  if (!daemon?.online) return;
  restoreContext(sessionId, held);
  if (granted && held.subscribed) {
    if (held.remoteFiles) resumeFiles(sessionId, held);
    sendDraft(sessionId, held);
    drainWaiting(sessionId, held);
  }
  syncSession(sessionId);
  arrived();
}

// Keep the revision with a prompt, including offline and across devices.
// A restore keeps the run id but does not approve work from before it.
let archiveThrough = 0;
export function observeArchive(session: Session) {
  invalidatePreview(session.id);
  const revision = session.archive_revision;
  if (!revision) return;
  archiveThrough = Math.max(archiveThrough, revision);
  const held = tracks.get(session.id);
  if (held && session.archived) held.blocked = true;
  for (const entry of outgoingOf(session.id)) {
    if (!entry.failed && !entry.posted && (entry.archiveSeen ?? 0) < revision) refused(entry.key);
  }
}

// Reopen a background subscription after the Hub grants a fresh target.
// Do not require the user to revisit a tab to send offline work.
export function resumePending(sessions: Session[], owner: (preset: string) => Target | undefined): void {
  const pending = new Set(outbox.list.filter((entry) => !entry.failed).map((entry) => entry.sessionId));
  for (const [id, held] of tracks) if (held.unsentDraft !== null) pending.add(id);
  if (!pending.size) return;
  for (const session of sessions) {
    if (!pending.has(session.id) || session.needs_access || session.archived) continue;
    const target = owner(session.preset_id);
    if (!target) continue;
    const held = track(session.id);
    if (held.machineId && !held.closing) watch(session.id, target, false);
    else if (target.online && !warm.has(session.id)) {
      held.blocked = false;
      deliver(session.id, held, target);
    }
  }
}

// The Hub must still grant this machine access. Imported edits require
// explicit confirmation in the composer, even on a files-only draft.
function deliver(id: string, held: Track, target: Target) {
  const owner = target.machineId;
  if (held.delivering || held.blocked || held.moving || (held.editOwner ?? held.owner ?? owner) !== owner) return;
  if (!canDeliver(id, held, owner) || !daemonAt(target)) return;
  held.owner = held.machineId = owner;
  held.closing = held.needsCache = held.awaiting = true;
  held.delivering = new Set();
  scheduleDelivery();
}

function canDeliver(id: string, held: Track, owner: string) {
  return (held.unsentDraft !== null && !held.conflict) ||
    outgoingOf(id).some((entry) => !entry.failed && entry.machineId === owner);
}

const deliveryProgress = new Map<number, () => void>();
let scheduled = false;
function scheduleDelivery() {
  if (scheduled) return;
  scheduled = true;
  queueMicrotask(() => {
    scheduled = false;
    // A slow daemon must never occupy another machine's delivery slots.
    // Keep a receipt slot free even when two large drafts are on their way.
    const opening = new Map<string, number>();
    const receipts = new Map<string, number>();
    for (const held of tracks.values()) {
      const machine = held.machineId;
      if (machine && held.delivering && held.awaiting && held.subscribed) {
        const slots = held.deliveryDraft ? opening : receipts;
        slots.set(machine, (slots.get(machine) ?? 0) + 1);
      }
    }
    for (const [id, held] of tracks) {
      const machine = held.machineId;
      if (!held.delivering || held.retryTimer || !machine || held.subscribed || !daemons.get(machine)?.online) continue;
      held.deliveryDraft = held.unsentDraft !== null && !held.conflict;
      const slots = held.deliveryDraft ? opening : receipts;
      const count = slots.get(machine) ?? 0;
      if (count >= 2) continue;
      held.delivering = new Set(outgoingOf(id).filter((q) => q.machineId === machine && !q.failed)
        .slice(0, RECEIPT_LIMIT).map((q) => q.key));
      if (!subscribe(id, held, machine, 0)) continue;
      slots.set(machine, count + 1);
      const renew = () => {
        window.clearTimeout(held.retryTimer);
        held.retryTimer = window.setTimeout(() => retryDelivery(id, held), 20_000);
      };
      deliveryProgress.set(held.stream!, renew);
      renew();
    }
  });
}

function deliveryReady(id: string, held: Track) {
  if (held.stream) deliveryProgress.delete(held.stream);
  window.clearTimeout(held.retryTimer);
  held.retryTimer = undefined;
  held.awaiting = false;
  held.failures = 0;
  setContent((draft) => { delete draft.views[id].deliveryError; });
  scheduleDelivery();
}

// Hub grants can reach the client before the daemon learns of a restored
// session. Retry only while the same live grant covers this exact session.
function retryDelivery(id: string, held: Track) {
  const machine = held.machineId;
  unsubscribe(id, held);
  const attempt = held.failures = (held.failures ?? 0) + 1;
  const target = locate?.(id, "deliver");
  if (!machine || !target?.online || machine !== target.machineId || !canDeliver(id, held, machine)) return;
  if (attempt > 3) {
    setContent((draft) => { draft.views[id].deliveryError = true; });
    return;
  }
  held.machineId = machine;
  held.delivering = new Set();
  held.retryTimer = window.setTimeout(() => {
    held.retryTimer = undefined;
    if (tracks.get(id) !== held || held.machineId !== machine) return;
    if (target.valid?.() === false || locate?.(id, "deliver") !== target) return suspendSession(id);
    scheduleDelivery();
  }, 1000 * 3 ** (attempt - 1));
}

export function resumeTerminals(target: Target): void {
  if (beside?.following(target.machineId)) daemonAt(target);
}

export function connectMachine(target: Target): void {
  daemonAt(target);
}

/** A rejected link is closed permanently. A retry uses the latest live
 * grant and never resurrects a revoked endpoint. */
export function retryMachine(target?: Target): void {
  if (!target?.online || target.valid?.() === false || !daemons.get(target.machineId)?.refused) return;
  disconnectMachine(target.machineId);
  daemonAt(target);
}

/** The connection to a machine, made when there is none. */
function daemonAt(target: Target): Daemon | undefined {
  if (!target.online || (target.valid && !target.valid())) return;
  let daemon = daemons.get(target.machineId);
  if (!daemon) {
    const frames = new Frames();
    const made: Daemon = {
      linkThreads: target.linkThreads,
      frames, streams: new Set(), posting: new Set(), uplink: new Uplink(), commands: commandLanes(),
      link: undefined!, online: false,
      requests: createRequests<Reply>((id, expired) => {
        frames.drop(id);
        if (expired) made.link.send({ type: "cancel_request", request_id: id });
      }),
    };
    made.link = connect(target, made);
    daemons.set(target.machineId, (daemon = made));
  }
  return daemon;
}

export const extensionVersion = (id: string) => content.views[id]?.extensionVersion ?? 0;

/** A manual refresh joins an outstanding read. A change to settings
 *  supersedes even an outstanding read. */
export function refreshContext(id: string, changed = false): void {
  const held = tracks.get(id);
  if (!held) return;
  if (changed) {
    held.memory = undefined;
    held.model = undefined;
  }
  if (changed || held.extensions?.until !== Infinity) held.extensions = undefined;
  setContent((draft) => {
    const view = draft.views[id];
    if (view) view.extensionVersion = (view.extensionVersion ?? 0) + 1;
  });
}

export function invalidateExtensions(machineId: string): void {
  for (const [id, held] of tracks) {
    if (held.machineId === machineId) refreshContext(id, true);
  }
}

// A panel may open before the Hub has authorized its machine.
function contextTrack(id: string): Track {
  const held = track(id);
  if (!held.machineId || !daemons.get(held.machineId)?.online) held.refreshOnConnect = true;
  return held;
}

/** Share an outstanding query, never a completed memory listing. */
export function memory(id: string) {
  const held = contextTrack(id);
  if (held.memory) return held.memory;
  const reply = query(id, { kind: "memory" }, "memory").finally(() => {
    if (held.memory === reply) held.memory = undefined;
  });
  held.memory = reply;
  return reply;
}

/** Listing skills can start a CLI. Share one read across all three
 *  views of a watched session, including while waiting for a connection. */
export function extensions(id: string): Promise<ExtensionList> {
  const held = contextTrack(id);
  if (held.extensions && held.extensions.until > performance.now()) return held.extensions.reply;
  const reply = query(id, { kind: "extensions" }, "extensions");
  const entry = { until: Infinity, reply };
  held.extensions = entry;
  reply.then(
    () => { entry.until = performance.now() + EXTENSION_TTL; },
    () => { if (held.extensions === entry) held.extensions = undefined; },
  );
  return reply;
}

/** A switch returns a fresh list. A tab reopened during the write also
 *  observes the change, without starting another CLI to read it back. */
export async function setExtension(sessionId: string, id: string, enabled: boolean): Promise<void> {
  const held = tracks.get(sessionId);
  const machine = held?.machineId;
  if (!machine || !daemons.get(machine)?.online) throw new Error("offline");
  if (content.views[sessionId]?.switchingExtension) return;
  const version = extensionVersion(sessionId);
  setContent((draft) => { draft.views[sessionId].switchingExtension = true; });
  let result: ExtensionList | undefined;
  try {
    result = await query(sessionId, { kind: "set_extension", id, enabled }, "extensions");
  } finally {
    // A successful write can still fail to return the new list.
    if (tracks.get(sessionId) === held) {
      const current = held.machineId === machine && extensionVersion(sessionId) === version;
      setContent((draft) => { draft.views[sessionId].switchingExtension = false; });
      invalidateExtensions(machine);
      if (current && result) {
        held.extensions = { until: performance.now() + EXTENSION_TTL, reply: Promise.resolve(result) };
      }
    }
  }
}

function arrived(): void {
  for (const look of [...arrivals]) look();
}

function reached(find: () => Daemon | undefined, signal?: AbortSignal): Promise<Daemon | undefined> {
  signal?.throwIfAborted();
  const current = find();
  if (current?.online) return Promise.resolve(current);
  if (current?.refused) return Promise.reject(new Error(current.refused));
  return new Promise((resolve, reject) => {
    const finish = (daemon?: Daemon) => {
      window.clearTimeout(timeout);
      signal?.removeEventListener("abort", cancel);
      arrivals.delete(look);
      if (daemon?.refused) reject(new Error(daemon.refused));
      else resolve(daemon);
    };
    const cancel = () => finish();
    const look = () => {
      const daemon = find();
      if (daemon?.online || daemon?.refused) finish(daemon);
    };
    const timeout = window.setTimeout(cancel, CONNECT_WAIT);
    arrivals.add(look);
    signal?.addEventListener("abort", cancel);
  });
}

/** Asks a machine something that is about no session. Resolves with the
 *  reply of kind `expect`; rejects with the daemon's complaint, or when the
 *  machine cannot be reached. */
export async function ask<K extends Reply["kind"]>(
  target: Target,
  what: MachineQuery,
  expect: K,
  signal?: AbortSignal,
): Promise<Extract<Reply, { kind: K }>> {
  const connection = daemonAt(target);
  if (!connection) throw new Error("offline");
  const daemon = await reached(() => connection, signal);
  if (!daemon) throw new Error("offline");
  const slow = what.kind === "archive" || what.kind === "project_transfer" ||
    what.kind === "update_server" || what.kind === "harness";
  const reply = await daemon.requests.ask((request_id) => daemon.link.send({ type: "ask", request_id, query: what }),
    slow ? 900_000 : 90_000, signal);
  return expected(reply, expect);
}

/** A confirmed rejection can be retried differently from a lost reply. */
export class DaemonError extends Error {}

/** The reply as the kind that was asked for; throws the daemon's complaint. */
function expected<K extends Reply["kind"]>(reply: Reply, expect: K): Extract<Reply, { kind: K }> {
  if (reply.kind === "failed") throw new DaemonError(reply.text);
  if (reply.kind !== expect) throw new Error("unexpected reply");
  return reply as Extract<Reply, { kind: K }>;
}

function warmSize(id: string, held: Track): number {
  const transcript = Math.max(held.estimate ?? 0, held.bytes + (held.history?.bytes ?? 0));
  const view = untrack(() => content.views[id]);
  const draft = view ? messageSize(view.draft, view.draftFiles) : 0;
  const conflict = held.conflict ? messageSize(held.conflict.text, held.conflict.attachments) : 0;
  const files = (view?.hiddenFiles?.slots.length ?? 0) * 64;
  return transcript + draft + conflict + files + (held.queueBytes ?? 0) + (held.formBytes ?? 0) + (held.sideBytes ?? 0);
}

// A live subscription can also re-enter replay after broadcast lag.
function catchingUp(held: Track): boolean {
  return !!(held.awaiting || held.history);
}

/** A cached prefix cannot establish whether a search target still exists. */
export function synchronized(id: string): boolean {
  const current = content.views[id];
  const held = tracks.get(id);
  return !!current?.loaded && !current.syncing && !current.syncError && !!held?.subscribed && !catchingUp(held);
}

/** Only a version already committed to the visible list can satisfy a
 *  completion notice. Both Hub and live status may overtake history. */
export function receivedThrough(id: string, notice = 0): boolean {
  const view = content.views[id];
  if (!view || view.through === undefined) return false;
  void view.rev;
  const held = tracks.get(id);
  return !!held?.control && held.seq >= Math.max(view.through, notice);
}

// A tab can lose focus before even one round trip. Let small opens finish:
// cancelling those would discard every answer while cycling through tabs.
// Pause only paged history, at a cursor we can resume on the next idle slot.
function pauseReplay(id: string, held: Track) {
  if (!held.history || !held.machineId || !held.subscribed || !held.stream ||
      held.posting || held.requestsInFlight || hasPending(id, held)) return;
  send(id, { type: "close", session_id: id });
  closeStream(held.machineId, held.stream);
  endStream(id, held);
}

function keepWarm(id: string): void {
  warm.delete(id);
  warm.add(id);
  trimWarm();
}

// Finish explicit visits newest first. An open can still be waiting for
// disk when another slot becomes available, so check capacity at send time.
function resumeVisits(machine: string) {
  if (document.hidden || !daemons.get(machine)?.online) return;
  for (const id of Array.from(warm).reverse()) {
    const held = tracks.get(id);
    if (held?.machineId === machine && held.requested) syncSession(id);
  }
}

function warmSlot(machine: string) {
  let busy = 0;
  for (const id of warm) {
    const held = tracks.get(id);
    if (held?.machineId === machine && held.subscribed && catchingUp(held) && ++busy >= WARM_OPENS) return false;
  }
  return true;
}

function trimWarm(): void {
  let bytes = 0;
  let count = 0;
  for (const id of Array.from(warm).reverse()) {
    const held = tracks.get(id)!;
    const size = warmSize(id, held);
    if (count < WARM_LIMIT && bytes + size <= WARM_BYTES) {
      bytes += size;
      count++;
      continue;
    }
    warm.delete(id);
    closeIfDone(id, held);
  }
}

let locate: ((id: string, purpose: "view" | "prefetch" | "deliver") => Target | undefined) | undefined;
let recent: Awaited<ReturnType<typeof recentSessions>> = [];

function canRestore(held: Track) {
  return !!held.awaiting && !held.delivering && !held.recovering && !held.seq;
}

function showPreview(id: string, held: Track, rows: Item[], source: PreviewSource = "cache") {
  if (!canRestore(held) || !rows.length || (source !== "live" && held.preview)) return;
  held.preview = { source, rows };
  setContent((draft) => {
    draft.views[id].preview = rows.map((item) => ({ ...item, fresh: false }));
  });
}

function invalidatePreview(id: string) {
  previews.delete(id);
  const held = tracks.get(id);
  if (held?.preview?.source !== "pairing") return;
  held.preview = undefined;
  setContent((draft) => { delete draft.views[id].preview; });
}

function clearPreviews(machine?: string) {
  for (const [id, page] of previews) if (!machine || page.owner === machine) previews.delete(id);
  for (const [id, held] of tracks) {
    if (held.preview?.source === "pairing" && (!machine || held.owner === machine)) invalidatePreview(id);
  }
}

/** One-use previews are independent of the cache and live subscription.
 * A changed thread or a replaced connection invalidates even an in-flight read. */
export async function previewRecent(target: Target, threads: ThreadRevision[]) {
  const batch = { owner: target.machineId };
  for (const { id } of threads) previews.set(id, batch);
  const reply = await ask(target, { kind: "previews", threads }, "previews").catch(() => undefined);
  for (const { id } of threads) {
    if (previews.get(id) !== batch) continue;
    previews.delete(id);
    const rows = reply?.items[id];
    if (!rows?.length || target.valid?.() === false || document.hidden) continue;
    const held = tracks.get(id);
    if (!held) previews.set(id, { ...batch, rows });
    else if (held.machineId === target.machineId && !held.blocked) showPreview(id, held, rows, "pairing");
  }
}

export function preloadRecent(targetOf: NonNullable<typeof locate>): void {
  locate = targetOf;
  recent = [];
  void recentSessions().then((entries) => {
    if (locate !== targetOf) return;
    recent = entries;
    schedulePreload();
  });
}

// Foreground and pending work always start first. The next idle opportunity
// comes from a real event (open, reconnect or visibility), never a poll.
function schedulePreload(): void {
  if (!locate || document.hidden || preload !== undefined) return;
  preload = window.setTimeout(() => {
    preload = undefined;
    if (!locate || document.hidden) return;
    const busy = new Set<string>();
    for (const held of tracks.values()) {
      if (held.machineId && catchingUp(held) && held.subscribed) busy.add(held.machineId);
    }
    for (const id of warm) {
      const held = tracks.get(id);
      if (!held?.machineId || held.subscribed || busy.has(held.machineId) ||
          !daemons.get(held.machineId)?.online || content.views[id]?.syncError) continue;
      syncSession(id);
      return;
    }
    if (warm.size >= WARM_LIMIT) return;
    let remaining = WARM_BYTES;
    for (const id of warm) remaining -= warmSize(id, tracks.get(id)!);
    for (const { id, owner, bytes } of recent) {
      if (bytes > remaining || tracks.has(id) || busy.has(owner)) continue;
      const target = locate(id, "prefetch");
      if (!target || target.machineId !== owner) continue;
      // Start at most one new machine connection per idle slot.
      watch(id, target, false);
      const held = tracks.get(id);
      if (!held?.machineId) continue;
      held.closing = true;
      held.requested = false;
      held.estimate = bytes;
      // A speculative read must never evict a more recently viewed session.
      const newer = [...warm];
      warm.clear();
      warm.add(id);
      for (const previous of newer) warm.add(previous);
      recent = recent.filter((entry) => entry.id !== id);
      if (!daemons.get(owner)?.online) schedulePreload();
      return;
    }
  }, 450);
}

export function unwatch(sessionId: string): void {
  const held = tracks.get(sessionId);
  if (!held?.machineId) return;
  held.closing = true;
  sendDraft(sessionId, held);
  if (!held.blocked && !document.hidden && (held.subscribed || held.requested)) keepWarm(sessionId);
  closeIfDone(sessionId, held);
}

function hasPending(sessionId: string, held: Track): boolean {
  return !!held.writing || held.unsentDraft !== null || outgoingOf(sessionId).some((entry) => !entry.failed);
}

function closeIfDone(sessionId: string, held: Track): void {
  if (held.writing || held.posting || held.requestsInFlight || warm.has(sessionId) || !held.closing || !held.machineId) return;
  const machine = held.machineId;
  const pending = hasPending(sessionId, held);
  const deliveries = held.delivering;
  if (deliveries && pending && (held.awaiting || (held.deliveryDraft && held.unsentDraft !== null && !held.conflict)
      || outgoingOf(sessionId).some((entry) => deliveries.has(entry.key) && !entry.failed))) return;
  unsubscribe(sessionId, held);
  releaseView(sessionId, held);
  if (pending && canDeliver(sessionId, held, machine)) {
    const target = locate?.(sessionId, "deliver");
    if (target?.machineId === machine && target.online) deliver(sessionId, held, target);
  }
}

// Do not pin every transcript ever visited in the webview. A fresh watch
// can read the last complete cache transaction while the daemon catches up.
function releaseView(id: string, held: Track): void {
  if (held.machineId || tracks.get(id) !== held) return;
  flush(id, held);
  if (held.keepTimer !== undefined) {
    window.clearTimeout(held.keepTimer);
    // A later open can resume at the last committed cursor. Never retain
    // an evicted view to wait for a busy disk.
    if (!held.saving) keep(id, held, true);
  }
  checkpoint(id, held);
  held.history = undefined;
  if (hasPending(id, held)) {
    held.needsCache = true;
    held.restored = Promise.resolve();
    resetHistory(id, held);
    setContent((draft) => {
      const view = draft.views[id];
      view.syncing = false;
      view.queue = [];
      view.side = null;
    });
    return;
  }
  tracks.delete(id);
  dropPending(id);
  setContent((draft) => { delete draft.views[id]; });
}

/** A stream belongs to a single subscription, never to its tab or title. */
export function openStream(machineId: string): number {
  const stream = ++streamSequence;
  daemons.get(machineId)?.streams.add(stream);
  return stream;
}

export function closeStream(machineId: string, stream: number): void {
  const daemon = daemons.get(machineId);
  deliveryProgress.delete(stream);
  daemon?.streams.delete(stream);
  daemon?.frames.drop(stream);
}

function endStream(id: string, held: Track) {
  held.subscribed = false;
  held.awaiting = true;
  held.stream = held.remoteFiles = held.uploads = held.control = held.forms = undefined;
  held.checking = held.moreReceipts = undefined;
  setContent((draft) => { draft.views[id].controlsReady = false; });
}

function unsubscribe(sessionId: string, held: Track): void {
  const freed = held.subscribed && catchingUp(held) && held.machineId;
  if (held.subscribed) send(sessionId, { type: "close", session_id: sessionId });
  if (held.stream && held.machineId) closeStream(held.machineId, held.stream);
  if (held.delivering) scheduleDelivery();
  window.clearTimeout(held.retryTimer);
  held.retryTimer = undefined;
  held.delivering = undefined;
  held.deliveryDraft = undefined;
  endStream(sessionId, held);
  held.requested = false;
  held.draftSettled?.();
  held.machineId = undefined;
  held.memory = undefined;
  held.extensions = undefined;
  if (freed) resumeVisits(freed);
}

/** A closed pane must not keep a deleted or reassigned session live. */
export function suspendSession(id: string): void {
  warm.delete(id);
  const held = tracks.get(id);
  if (held) {
    unsubscribe(id, held);
    releaseView(id, held);
  }
}

/** Keep oversized edits local, including across reconnects. Only measure
 *  escaped UTF-8 when the worst-case expansion could reach the limit. */
function fitsMessage(sessionId: string, text: string, files: Attachment[]): boolean {
  if (text.length <= PROMPT_LIMIT && ((!files.length && text.length * 6 + 7 <= PROMPT_LIMIT)
      || new Blob([JSON.stringify([text, files])]).size <= PROMPT_LIMIT)) {
    if (content.views[sessionId]?.error === t.chat.tooLong) showError(sessionId, "");
    return true;
  }
  showError(sessionId, t.chat.tooLong);
  return false;
}

/** Keeps what is typed in a session's message box: here at once, and on the
 *  daemon shortly after, where the other devices get it from. */
export function setDraft(sessionId: string, text: string, files?: Attachment[]): void {
  const held = track(sessionId);
  keepReferenced(sessionId, text);
  const saved = files ?? content.views[sessionId]?.draftFiles;
  const kept = saved?.filter((file) => !!file.marker && text.includes(file.marker));
  showDraft(sessionId, text, files || kept?.length !== saved?.length ? kept : undefined, false);
  if (held.unsentDraft === null) pendingEdit(sessionId, true);
  held.unsentDraft = text;
  held.draftOrigin = `${DEVICE}:${++draftSequence}`;
  persistDraft(sessionId, held);
  window.clearTimeout(held.draftTimer);
  // An emptied box means the text was sent or dropped: say so right away.
  if (text) held.draftTimer = window.setTimeout(() => sendDraft(sessionId, held), DRAFT_DELAY);
  else sendDraft(sessionId, held);
}

// Keep disk reservations in send order. An answer, Stop or keystroke
// never waits behind this chain. A pane can close during an IndexedDB write.
function submit<T>(id: string, held: Track, write: () => Promise<T>): Promise<T> {
  const result = (held.writing ?? Promise.resolve()).then(write);
  const done = result.then(() => {}, () => {}).finally(() => {
    if (held.writing !== done) return;
    held.writing = undefined;
    if (tracks.get(id) !== held) return;
    if (!held.machineId) {
      // A Hub snapshot can arrive after the draft was consumed but
      // before IndexedDB exposed the new outbox row. Recheck its grant.
      if (!hasPending(id, held)) return releaseView(id, held);
      const target = locate?.(id, "deliver");
      if (target?.online && target.machineId === held.owner) deliver(id, held, target);
      return;
    }
    if (held.unsentDraft !== null && !held.draftTimer) sendDraft(id, held);
    if (held.closing) closeIfDone(id, held);
  });
  held.writing = done;
  return result;
}

function consuming(id: string, held: Track): boolean {
  const base = held.draftBase;
  return base !== undefined && (held.reserving?.includes(base) || outgoingOf(id).some((entry) =>
    !entry.failed && entry.machineId === held.owner && entry.draft?.includes(base)));
}

// A send in the same input event can precede the next reactive flush.
export function selectEffort(id: string, effort: Session["effort"]) {
  const held = tracks.get(id);
  if (held) held.effort = effort;
}

function intent(sessionId: string, held: Track, mode: SendMode = "queue"): PromptIntent | undefined {
  const view = content.views[sessionId];
  const at = view?.turns.at(-1);
  const cached = at === undefined ? undefined : view.items[at];
  const turn = held.observed ? held.observed.turn ?? undefined : cached?.id;
  const busy = held.observed?.busy ?? (cached?.body.kind === "user" && cached.body.active);
  return turn
    ? { mode: busy || mode === "interrupt" ? mode : "after", turn } : undefined;
}

/** A confirmation dialog must not retarget an interruption to a new turn. */
export function promptBoundary(id: string, mode: SendMode): string {
  const held = tracks.get(id);
  const target = held && intent(id, held, mode);
  return target ? target.mode + "/" + target.turn : "";
}

/** The composer sends its own draft. A code review or a history entry
 *  leaves whatever the user was typing in the composer alone. */
export function prompt(
  sessionId: string, text: string, attachments: Attachment[] = [], mode: SendMode = "steer", consumeDraft = false,
  notify?: Record<string, string>, remote?: CrossReference[],
): Promise<boolean> | false {
  const held = tracks.get(sessionId);
  const machineId = held?.owner;
  if (!held || !machineId || held.blocked || !fitsMessage(sessionId, text, attachments)) return false;
  showError(sessionId, "");
  const during = intent(sessionId, held, mode);
  const insert = mode === "interrupt";
  const online = () => tracks.get(sessionId) === held && held.machineId === machineId &&
    !held.blocked && (!held.awaiting || !!held.control) && !!daemons.get(machineId)?.online;
  if (insert && (!online() || !during)) {
    showError(sessionId, t.chat.stopOffline);
    return false;
  }
  const { draftBase, sendingDraft, sharedDraft, effort } = held;
  const runId = held.runId ?? content.views[sessionId]?.runId ?? sessionId;
  const archiveSeen = archiveThrough;
  const draft = consumeDraft && (sharedDraft || sendingDraft) && !consuming(sessionId, held)
    ? [draftBase, sendingDraft].filter((id): id is string => id !== undefined) : undefined;
  const local = new Map<string, File>();
  let uploaded = Date.now();
  if (consumeDraft && attachments.length) {
    const accepted = new Set(held.remoteFiles?.map((file) => file.path));
    for (const part of filesIn(sessionId, text)) {
      if (part.file && part.attachment && !accepted.has(part.attachment.path)) {
        local.set(part.marker, part.file);
        uploaded = Math.min(uploaded, part.uploaded ?? 0);
      }
    }
  }
  const failed = () => { if (tracks.has(sessionId)) showError(sessionId, t.chat.draftStorage); };
  const finish = consumeDraft ? takeEdit(sessionId, local, failed) : undefined;
  if (draft) held.reserving = draft;
  if (consumeDraft) {
    window.clearTimeout(held.draftTimer);
    held.draftTimer = undefined;
    settleDraft(sessionId, held);
    dropPending(sessionId);
    showDraft(sessionId, "", [], false);
  }
  return submit(sessionId, held, async () => {
    const immediate = insert || online();
    const entry = await hold({
      sessionId, runId, archiveSeen, text, attachments, machineId, during, draft, effort: effort ?? undefined, notify, remote,
    }, !immediate, local, uploaded);
    if (draft && held.reserving === draft) held.reserving = undefined;
    if (!entry) {
      if (finish) {
        // Never overwrite typing or a remote edit that arrived during the write.
        const restore = tracks.get(sessionId) === held && held.owner === machineId && !held.conflict &&
          held.unsentDraft === null && !content.views[sessionId]?.draft;
        const origin = DEVICE + ":" + ++draftSequence;
        const waiting = Array.from(local, ([marker, file]) => ({ marker, name: file.name, type: file.type }));
        const files = attachments.filter((file) => !file.marker || !local.has(file.marker));
        void finish({ id: sessionId, owner: machineId, origin, base: draftBase, text, files, waiting }, restore).catch(failed);
        if (restore) {
          restoreLocal(sessionId, attachments, local);
          setDraft(sessionId, text, files);
        }
      }
      if (tracks.has(sessionId)) showError(sessionId, t.chat.storageFull);
      return false;
    }
    void finish?.().catch(failed);
    if (online()) drainWaiting(sessionId, held);
    return true;
  });
}

// Send older offline prompts before accepting fresh ones on the new socket.
function drainWaiting(id: string, held: Track) {
  const owner = held.owner;
  if (!owner || held.blocked || held.awaiting && !held.control && !held.delivering) return;
  for (const entry of outgoingOf(id)) {
    if (!entry.failed && !entry.posted && entry.machineId === owner) post(held, entry.key, owner);
  }
}

export function resend(
  sessionId: string, key: string, confirmedOwner?: string, cli?: Cli, approvedRun?: string,
): void {
  const held = tracks.get(sessionId);
  const owner = held?.owner;
  if (!held || !owner || held.blocked || (held.awaiting && !held.control && !held.delivering)) return;
  const current = confirmedOwner === owner ? intent(sessionId, held) : undefined;
  void submit(sessionId, held, async () => {
    if (tracks.get(sessionId) !== held || owner !== held.owner) return;
    const entry = outgoingOf(sessionId).find((row) => row.key === key);
    if (entry?.notify && (!approvedRun || approvedRun !== held.runId || approvedRun !== content.views[sessionId]?.runId)) {
      return showError(sessionId, t.thread.notifyChanged);
    }
    post(held, key, owner, confirmedOwner === owner, current, cli);
  });
}

function connected(daemon: Daemon, held: Track, id: string): boolean {
  return daemon.online && tracks.get(id) === held && !held.blocked && daemons.get(held.machineId ?? "") === daemon;
}

function writable(daemon: Daemon, held: Track, id: string): boolean {
  return connected(daemon, held, id) && (!held.awaiting || !!held.control);
}

function post(held: Track, key: string, machineId: string, confirmed = false, current?: PromptIntent, cli?: Cli) {
  const daemon = daemons.get(machineId);
  if (!daemon?.online || daemon.posting.has(key)) return;
  const entry = planPost(key, machineId, confirmed, held.draftBase, current, cli);
  if (!entry) return;
  const { sessionId, text, during, draft, effort } = entry;
  if (confirmed && held.runId) {
    entry.runId = held.runId;
    entry.archiveSeen = archiveThrough;
  }
  // Switching subscriptions on the same socket keeps the transmission.
  // A new socket starts its own set and may retry unfinished fragments.
  const posting = daemon.posting;
  posting.add(key);
  const sending = (held.posting ?? Promise.resolve()).then(async () => {
    const connectedHere = () => daemon.posting === posting && connected(daemon, held, sessionId);
    const valid = () => connectedHere() && posting.has(key) &&
      outgoingOf(sessionId).some((item) => item.key === key && (!item.failed || confirmed));
    let committing = false;
    let storageError = false;
    let linkError: string | undefined;
    const commit = async () => {
      try {
        committing = await markPosted(entry);
        return committing;
      } catch {
        storageError = true;
        return false;
      }
    };
    try {
      if (entry.local && (confirmed || Date.now() - (entry.uploaded ?? 0) >= 23 * 3_600_000)) {
        await refreshUploads(entry, (file) => upload(sessionId, file, valid, () => {}));
      }
      if (entry.remote?.length && valid()) {
        linkError = t.thread.referenceChanged;
        if (daemon.linkThreads && entry.remote.every((ref) => ref.from === machineId &&
          ref.source.id === sessionId && ref.source.run_id === entry.runId)) {
          linkError = await daemon.linkThreads(key, entry.remote);
        }
      }
      if (!linkError && await transmitCommand(daemon, {
        type: "prompt", session_id: sessionId, run_id: entry.runId ?? sessionId, archive_seen: entry.archiveSeen ?? 0, text,
        attachments: entry.attachments, key, during, draft, effort, notify: entry.notify,
      }, valid, commit)) return;
    } catch { /* Preserve the same message and attachment bytes for a retry. */ }
    posting.delete(key);
    if (!outgoingOf(sessionId).some((item) => item.key === key)) return;
    if (!committing && !storageError && !connectedHere()) return;
    refused(key);
    if (tracks.get(sessionId) === held) {
      showError(sessionId, linkError ?? (storageError ? t.chat.storageFull : t.chat.queueOffline));
      sendDraft(sessionId, held);
    }
  }).finally(() => {
    if (held.posting !== sending) return;
    held.posting = undefined;
    if (held.closing && tracks.get(sessionId) === held) closeIfDone(sessionId, held);
  });
  held.posting = sending;
}

// A tab switch can pause a paged replay. Keep its control subscription
// alive until every question submission has a receipt, even after eviction.
function textRequest(sessionId: string, daemon: Daemon, held: Track,
  make: (id: string) => Extract<TextCommand, { type: "respond" | "side" }>) {
  held.requestsInFlight++;
  return daemon.requests.ask((id) => {
    const message = make(id);
    void transmitCommand(daemon, message, () => writable(daemon, held, message.session_id))
      .catch(() => false).then((sent) => {
        if (!sent) daemon.requests.settle(id, { kind: "failed", text: t.chat.queueOffline });
      });
    return true;
  }, "queued").finally(() => {
    held.requestsInFlight--;
    if (held.closing && tracks.get(sessionId) === held) closeIfDone(sessionId, held);
  });
}

/** Goes back to before the user's message `itemId`: that message and all
 *  after it leave the session, and the agent no longer knows of them. The
 *  daemon says so when it cannot. False when it cannot be reached right now. */
export function rewind(sessionId: string, itemId: string): boolean {
  showError(sessionId, "");
  return send(sessionId, { type: "rewind", session_id: sessionId, item_id: itemId });
}

function currentTurn(sessionId: string): string | undefined {
  const held = tracks.get(sessionId);
  return held?.control ? held.observed?.turn ?? undefined : undefined;
}

export function itemPosition(sessionId: string, id: string): number | undefined {
  return tracks.get(sessionId)?.ords.get(id);
}

export function interrupt(sessionId: string, next?: string): void {
  const turn = currentTurn(sessionId);
  const sent = turn && send(sessionId, { type: "interrupt", session_id: sessionId, turn, next });
  showError(sessionId, sent ? "" : t.chat.stopOffline);
}

export function stopTask(sessionId: string, itemId: string, task: string): void {
  const sent = send(sessionId, { type: "stop_task", session_id: sessionId, item_id: itemId, task });
  showError(sessionId, sent ? "" : t.chat.stopOffline);
}

/** Keep only the pending id. A secret answer is never queued or replayed. */
export async function respond(sessionId: string, itemId: string, response: UserResponse): Promise<void> {
  const held = tracks.get(sessionId);
  const daemon = held?.machineId ? daemons.get(held.machineId) : undefined;
  if (!daemon?.online || !held?.control || held.control !== held.stream ||
      !held.forms || !Array.from(held.forms.values()).some((item) => item.id === itemId)) {
    return showError(sessionId, t.item.retryAnswer);
  }
  if (content.views[sessionId]?.submitting.includes(itemId)) return;
  setContent((draft) => {
    const view = draft.views[sessionId];
    view.error = "";
    view.submitting.push(itemId);
  });
  let problem = "";
  const during = intent(sessionId, held);
  try {
    const reply = await textRequest(sessionId, daemon, held, (request_id) => ({
      type: "respond", request_id, session_id: sessionId, item_id: itemId, response, during, effort: held.effort ?? undefined,
    }));
    if (reply.kind === "failed") problem = reply.text;
    else if (reply.kind !== "submitted" && reply.kind !== "answer_queued") problem = t.item.checkAnswer;
  } catch {
    problem = t.item.checkAnswer;
  }
  if (tracks.get(sessionId) !== held) return;
  setContent((draft) => {
    const view = draft.views[sessionId];
    view.submitting = view.submitting.filter((id) => id !== itemId);
    if (problem) view.error = problem;
  });
}

/** Append one question, retaining the draft until the machine acknowledges
 * the exact version that was on screen. */
export async function askSide(sessionId: string, question: string): Promise<boolean> {
  const held = tracks.get(sessionId);
  const daemon = daemons.get(held?.machineId ?? "");
  if (!daemon || !held?.subscribed || held.sidePending || !fitsMessage(sessionId, question, [])) return false;
  held.sidePending = true;
  try {
    const reply = await textRequest(sessionId, daemon, held, (request_id) => ({
      base: content.views[sessionId]?.side?.revision ?? null, type: "side", request_id, session_id: sessionId, text: question,
    }));
    return reply.kind === "submitted";
  } catch {
    return false;
  } finally {
    held.sidePending = false;
  }
}

export function stopSide(sessionId: string, revision: string): void {
  send(sessionId, { type: "stop_side", session_id: sessionId, revision });
}

export function dismissSide(sessionId: string, revision: string): void {
  send(sessionId, { type: "dismiss_side", session_id: sessionId, revision });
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

function draftChange(held: Track, after?: string): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = window.setTimeout(done, CONNECT_WAIT);
    function done() {
      window.clearTimeout(timer);
      held.draftSettled = undefined;
      resolve();
    }
    held.draftSettled = () => {
      // A rejected write from another device can echo the old revision.
      if (after === undefined || held.draftBase !== after || !held.subscribed) done();
    };
  });
}

export async function recallQueued(sessionId: string, previous: Queued): Promise<boolean> {
  const held = tracks.get(sessionId);
  const daemon = held && daemons.get(held.machineId ?? "");
  if (!held || !daemon || !writable(daemon, held, sessionId)) return false;
  // A structured answer returns to its question independently of the
  // composer. Only plain messages consume a revision of the shared draft.
  const answer = previous.reply;
  if (!answer) {
    if (held.conflict || !held.remoteFiles || held.draftSettled) return false;
    sendDraft(sessionId, held);
    if (held.sendingDraft) await draftChange(held);
    if (held.draftBase === undefined || held.unsentDraft !== null || held.conflict || !held.remoteFiles) return false;
  }
  const base = held.draftBase ?? "";
  const finish = answer && await prepareAnswer(sessionId, answer).catch(() => {
    throw new Error(t.chat.draftStorage);
  });
  let saved: boolean | undefined;
  try {
    if (!writable(daemon, held, sessionId)) {
      saved = false;
      return false;
    }
    const reply = await daemon.requests.ask((request_id) => sendCommand(daemon, {
      type: "recall_queued", session_id: sessionId, request_id, id: previous.id, base,
    }));
    saved = expected(reply, "queue_recalled").saved;
  } finally {
    finish?.(saved);
  }
  if (!saved || previous.reply) return saved;
  // The request reply and subscription use independent forwarding tasks.
  if (held.draftBase === base && held.subscribed) await draftChange(held, base);
  if (held.draftBase === undefined || held.draftBase === base) throw new Error("offline");
  return true;
}

// A viewer tab can outlive its chat. Resolve its route through the live
// Hub grant even when the transcript was evicted from the warm cache.
function sessionDaemon(id: string) {
  const target = untrack(() => locate?.(id, "view"));
  return target ? daemonAt(target) : undefined;
}

export async function upload(sessionId: string, file: File, active: () => boolean, progress: (n: number) => void) {
  const archive_seen = archiveThrough;
  const daemon = await reached(() => sessionDaemon(sessionId));
  const held = tracks.get(sessionId);
  if (!daemon || held?.blocked || held?.moving || (held?.machineId && daemons.get(held.machineId) !== daemon)) {
    throw new Error("offline");
  }
  const id = crypto.randomUUID().replaceAll("-", "");
  let stored: Attachment | undefined;
  const uplink = daemon.uplink;
  await uplink.send(file, async (offset, data, end) => {
    if (daemon.uplink !== uplink || held?.blocked || held?.moving || !active() || !daemon.online || sessionDaemon(sessionId) !== daemon) throw new Error("offline");
    const reply = await daemon.requests.ask((request_id) => sendCommand(daemon, {
      type: "upload", request_id, session_id: sessionId, archive_seen, part: { id, name: file.name || "file", size: file.size, offset, data },
    }));
    if (end === file.size) stored = expected(reply, "stored").attachment;
    else expected(reply, "transferred");
    progress(end);
  });
  if (!stored) throw new Error("upload interrupted");
  return stored;
}

export async function writeBlock(target: Target, block: Uint8Array, start: number,
  write: (offset: number, data: string) => Promise<unknown>) {
  const daemon = daemonAt(target);
  if (!daemon) throw new Error("offline");
  const uplink = daemon.uplink;
  await uplink.send(block, async (offset, data) => {
    if (daemon.uplink !== uplink || daemonAt(target) !== daemon) throw new Error("offline");
    await write(start + offset, data);
  });
}

/** Commit a versioned edit with the original archive fence, even when
 * it needs to wait for a link or travel in several chunks. */
async function edit(sessionId: string, change:
  | { type: "edit_note"; change: NoteEdit }
  | { type: "change_files"; selection: FileSelection; restore: boolean }) {
  const archive_seen = archiveThrough;
  const daemon = await reached(() => sessionDaemon(sessionId));
  if (!daemon) throw new Error("offline");
  return daemon.requests.ask((request_id) => {
    void transmitCommand(daemon, { ...change, request_id, session_id: sessionId, archive_seen },
      () => daemon.online && sessionDaemon(sessionId) === daemon && daemon.requests.progress(request_id))
      .catch(() => false).then((sent) => {
        if (!sent) daemon.requests.settle(request_id, { kind: "failed", text: t.chat.queueOffline });
      });
    return true;
  }, "queued");
}

export async function editNote(id: string, change: NoteEdit) {
  return expected(await edit(id, { type: "edit_note", change }), "note_saved").version;
}

export async function changeFiles(id: string, selection: FileSelection, restore: boolean) {
  const reply = await edit(id, { type: "change_files", selection, restore });
  return expected(reply, "files_changed").revision;
}

// Read the device copy only if the panel opens before live controls arrive.
export async function restoreFileList(id: string) {
  const held = tracks.get(id);
  const owner = held?.owner;
  if (!owner || content.views[id]?.hiddenFiles) return;
  const saved = await asset<FileSelection>(id, owner, "hidden", "").read();
  if (!saved || tracks.get(id) !== held || held.owner !== owner) return;
  setContent((draft) => { if (draft.views[id]) draft.views[id].hiddenFiles ??= saved.meta; });
}

/** Snapshot the observed turn before the confirmation sheet opens. */
export function runWake(id: string, revision: string): Schedule | undefined {
  const held = tracks.get(id);
  if (!held?.control || !held.observed) return;
  return { action: "run", revision, ...held.observed };
}

export async function schedule(session: Session, change: Schedule) {
  const daemon = sessionDaemon(session.id);
  if (!daemon?.online) throw new Error(t.chat.queueOffline);
  const reply = await daemon.requests.ask((request_id) => sendCommand(daemon, {
    type: "schedule", request_id, session_id: session.id, run_id: session.run_id, change,
  }));
  return expected(reply, "wakes").entries;
}

export async function query<K extends Reply["kind"]>(
  sessionId: string,
  what: Query,
  expect: K,
  signal?: AbortSignal,
): Promise<Extract<Reply, { kind: K }>> {
  const archive_seen = archiveThrough;
  const daemon = await reached(() => sessionDaemon(sessionId), signal);
  if (!daemon) throw new Error("offline");
  return requestSession(daemon, sessionId, archive_seen, what, expect, signal);
}

/** A mention picker can preview an unopened thread without opening or
 *  marking it read, subscribing to edits or downloading its history. */
export async function previewMessages(target: Target, id: string, search: string, signal: AbortSignal) {
  const archive = archiveThrough;
  const daemon = await reached(() => daemonAt(target), signal);
  if (!daemon || target.valid?.() === false) throw new Error("offline");
  const result = await requestSession(daemon, id, archive,
    { kind: "read_thread", read: { limit: 10, search: search || undefined } }, "passages", signal);
  return result.messages;
}

async function requestSession<K extends Reply["kind"]>(
  daemon: Daemon, sessionId: string, archive_seen: number, what: Query, expect: K, signal?: AbortSignal,
) {
  const reply = await daemon.requests.ask((request_id) => {
    if (what.kind === "read_file") daemon.frames.file(request_id, (file) => {
      if (file) daemon.requests.settle(request_id, file);
      else daemon.requests.reject(request_id, t.viewer.readFailed);
    });
    return sendCommand(daemon, { type: "request", request_id, session_id: sessionId, archive_seen, query: what });
  }, undefined, signal);
  return expected(reply, expect);
}

/** Keep a quick tab switch from starting another CLI configuration read. */
export function defaultModel(id: string): Promise<string | null> {
  const held = track(id);
  if (held.model && held.model.expires > Date.now()) return held.model.result;
  const result = query(id, { kind: "model_default" }, "model_default").then((reply) => reply.model);
  held.model = { expires: Date.now() + 30_000, result };
  result.catch(() => { if (held.model?.result === result) held.model = undefined; });
  return result;
}

/** A missing live grant must not erase the identity on an offline draft. */
export function draftMachine(id: string) {
  const held = tracks.get(id);
  return held?.editOwner ?? held?.owner;
}

export function reachable(sessionId: string): boolean {
  const machineId = tracks.get(sessionId)?.machineId ?? locate?.(sessionId, "view")?.machineId;
  return !!machineId && content.daemons[machineId] === "online";
}

/** A purge removes synchronized history. Only the author may discard
 * text and uploads that have never reached that machine. */
export function forget(sessionId: string): void {
  previews.delete(sessionId);
  keepAnswers(sessionId);
  const held = tracks.get(sessionId);
  if (held) resetHistory(sessionId, held);
  suspendSession(sessionId);
  if (held && held.unsentDraft !== null) return;
  tracks.delete(sessionId);
  dropPending(sessionId);
  setContent((draft) => { delete draft.views[sessionId]; });
}

/** Retain local history, pending prompts and drafts across authorization changes. */
export function disconnectMachine(machineId: string): void {
  clearPreviews(machineId);
  const daemon = daemons.get(machineId);
  if (!daemon) return;
  daemons.delete(machineId);
  setContent((draft) => { delete draft.wakes[machineId]; });
  daemon.online = false;
  daemon.link.close();
  daemon.requests.abandon();
  staleContext(machineId);
  for (const [id, held] of tracks) {
    if (held.closing && held.machineId === machineId) suspendSession(id);
  }
  setContent((draft) => {
    delete draft.terminals[machineId];
    delete draft.daemons[machineId];
    delete draft.rejections[machineId];
    delete draft.delays[machineId];
  });
}

/** Closes every daemon connection and drops all content. */
export function closeAll(): void {
  previews.clear();
  archiveThrough = 0;
  for (const id of daemons.keys()) disconnectMachine(id);
  arrivals.clear();
  warm.clear();
  locate = undefined;
  recent = [];
  window.clearTimeout(preload);
  preload = undefined;
  tracks.clear();
  clearAnswers();
  setDraftIds([]);
  setContent((draft) => {
    draft.wakes = {};
    draft.views = {};
    draft.terminals = {};
    draft.daemons = {};
    draft.rejections = {};
    draft.delays = {};
  });
}

// Keep this on the subscription, since a cloud reconnect can replace the
// entire connection. Reads started while offline can still be shared.
function staleContext(machineId: string): void {
  const daemon = daemons.get(machineId);
  if (daemon) {
    daemon.commands = commandLanes();
    daemon.posting = new Set();
    daemon.uplink = new Uplink();
    for (const stream of daemon.streams) closeStream(machineId, stream);
  }
  for (const [id, held] of tracks) {
    if (held.machineId !== machineId) continue;
    if (held.subscribed && held.delivering) {
      window.clearTimeout(held.retryTimer);
      held.retryTimer = undefined;
      if (held.stream) deliveryProgress.delete(held.stream);
    }
    endStream(id, held);
    held.draftSettled?.();
    held.model = undefined;
    held.extensions = undefined;
    held.memory = undefined;
    held.refreshOnConnect = true;
  }
}

function restoreContext(id: string, held: Track): void {
  if (!held.refreshOnConnect) return;
  held.refreshOnConnect = false;
  refreshContext(id);
}

function connect(target: Target, daemon: Daemon): Link<ClientToDaemon> {
  const { machineId } = target;
  return createLink<DaemonToClient, ClientToDaemon>({
    meeting: target.meeting,
    onMessage: (message) => {
      if (daemons.get(machineId) !== daemon) return;
      if (message.type === "update") {
        daemon.link.send({ type: "update_ack" });
        if (!daemon.streams.has(message.stream)) return;
        message = message.message;
      } else if (message.type === "chunk") {
        const { lane } = message;
        const active = typeof lane === "string" ? daemon.requests.progress(lane)
          : daemon.streams.has(streamOf(lane));
        if (typeof lane === "object" && "draft" in lane) deliveryProgress.get(lane.draft)?.();
        const complete = active ? daemon.frames.read(message) : undefined;
        daemon.link.send({ type: "chunk_ack" });
        if (!complete) return;
        message = complete;
      }
      if (message.type === "response") daemon.requests.settle(message.request_id, message.reply);
      else if (message.type === "wake_index") {
        const { reset, entries } = message;
        setContent((draft) => {
          const current = draft.wakes[machineId];
          const index: Record<string, NextWake> = current ?? {};
          if (reset && current) {
            for (const id of Object.keys(current)) if (!Object.hasOwn(entries, id)) delete index[id];
          }
          for (const [id, wake] of Object.entries(entries)) {
            if (!wake) delete index[id];
            else if (index[id]) reconcile(wake, null)(index[id]);
            else index[id] = wake;
          }
          if (!current) draft.wakes[machineId] = index;
        });
      } else if (message.type === "notes_changed") {
        setContent((draft) => { draft.notes[machineId] = (draft.notes[machineId] ?? 0) + 1; });
      } else if (message.type === "terminals") {
        setContent((draft) => { draft.terminals[machineId] = message.terminals; });
      } else if (message.type === "term_output" || message.type === "term_exit" || message.type === "term_input_rejected") {
        beside?.heard(machineId, message);
      } else receive(machineId, message);
    },
    onStatus: (status, note) => {
      daemon.refused = status === "rejected" ? t.link.machineRejected(note.reason) : undefined;
      setContent((draft) => {
        draft.daemons[machineId] = status;
        if (daemon.refused) draft.rejections[machineId] = daemon.refused;
        else delete draft.rejections[machineId];
        if (status === "online") draft.notes[machineId] = (draft.notes[machineId] ?? 0) + 1;
      });
      if (daemon.online && status !== "online") staleContext(machineId);
      daemon.online = status === "online";
      scheduleDelivery();
      if (daemon.refused) arrived();
      if (!daemon.online) return daemon.requests.abandon();
      arrived();
      for (const [sessionId, held] of tracks) {
        if (held.machineId !== machineId || held.delivering) continue;
        restoreContext(sessionId, held);
        // Hiding the app can cancel preloading before the next idle slot.
        if (!warm.has(sessionId) || hasPending(sessionId, held)) syncSession(sessionId);
      }
      queueMicrotask(() => resumeVisits(machineId));
      schedulePreload();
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
  const daemon = machineId && daemons.get(machineId);
  return daemon ? sendCommand(daemon, message) : false;
}

// Observe changes to pending work without subscribing to every cached view.
const [draftIds, setDraftIds] = createSignal<string[]>([]);
export { draftIds };
function pendingEdit(id: string, pending: boolean) {
  setDraftIds((ids) => pending ? [...ids, id] : ids.filter((other) => other !== id));
  setContent((state) => { state.views[id].pendingDraft = pending; });
}

/** Recover pending edits before the first subscription. An unresolved conflict
 * must be compared again, never promoted to an unconditional overwrite. */
export function restoreEdits() {
  return readEdits(restoreEdit);
}

function restoreEdit({ id, owner, text, files, waiting, origin, base, sending, shared, conflict }: Edit, selected = false) {
  const held = track(id);
  held.editOwner = owner;
  held.draftOrigin = origin;
  held.draftBase = conflict ? undefined : base;
  held.sharedDraft = shared;
  held.sendingDraft = conflict ? undefined : sending;
  held.unsentDraft = text;
  held.resumeFiles = waiting.length > 0;
  restoreWaiting(id, waiting);
  showDraft(id, text, files, selected);
  pendingEdit(id, true);
}

export function recoverEdit(key: string): boolean {
  const copy = savedCopies().find((one) => one.key === key);
  if (!copy) return false;
  const { id, owner } = copy.edit;
  const held = track(id);
  const view = content.views[id];
  if (view?.draft || view?.draftFiles.length || held.unsentDraft !== null || held.writing ||
      held.owner && held.owner !== owner) return false;
  const base = held.draftBase;
  const edit = selectCopy(key);
  if (!edit) return false;
  restoreEdit(edit, true);
  if (held.remoteFiles && base !== undefined) {
    held.draftBase = base;
    held.sharedDraft = false;
    held.sendingDraft = undefined;
    queueMicrotask(() => {
      if (held.unsentDraft === null) return;
      resumeFiles(id, held);
      sendDraft(id, held);
    });
  }
  return true;
}

function persistDraft(id: string, held: Track) {
  if (held.unsentDraft === null || held.editTimer !== undefined) return;
  // Read the attachment list after the editor and Solid have applied the same edit.
  held.editTimer = window.setTimeout(() => {
    held.editTimer = undefined;
    const { unsentDraft: text, draftOrigin: origin, draftBase: base, sendingDraft: sending, owner } = held;
    if (!origin || !owner || text === null || tracks.get(id) !== held) return;
    const saved = new Map(content.views[id].draftFiles.filter((f) => f.marker && text.includes(f.marker))
      .map((file) => [file.marker, file]));
    const local = new Map<string, File>();
    const waiting: UploadRef[] = [];
    for (const { file, attachment, marker, stored, missingName } of filesIn(id, text)) {
      // An upload receipt alone does not commit a reference. Until the
      // machine accepts the draft, retain bytes even on a revision conflict.
      if (attachment && !file && !stored) saved.set(marker, attachment);
      else {
        saved.delete(marker);
        if (file) local.set(marker, file);
        waiting.push(stored ?? { marker, name: file?.name ?? missingName ?? "file", type: file?.type ?? "",
          size: file?.size, upload: uploadId(attachment?.path) });
      }
    }
    const failure = () => {
      if (tracks.get(id) === held && held.unsentDraft !== null) showError(id, t.chat.draftStorage);
    };
    void saveEdit({ id, owner: held.editOwner ?? owner, text, origin, base, sending, shared: held.sharedDraft,
      conflict: !!held.conflict, files: [...saved.values()], waiting },
      local, failure).catch(failure);
  }, 0);
}

/** Hands the daemon the draft typed here, if it does not have it yet. */
function sendDraft(sessionId: string, held: Track): void {
  window.clearTimeout(held.draftTimer);
  held.draftTimer = undefined;
  const text = held.unsentDraft;
  persistDraft(sessionId, held);
  if (text === null || !held.remoteFiles || held.blocked || held.moving || held.writing || consuming(sessionId, held)) return;
  const attachments = orderedFiles(sessionId, text, content.views[sessionId]?.draftFiles ?? []);
  const { draftBase: base, draftOrigin: origin } = held;
  if (base === undefined || !origin || held.sendingDraft || held.conflict) return;
  if (!attachments || !fitsMessage(sessionId, text, attachments)) return;
  const daemon = daemons.get(held.machineId ?? "");
  if (!daemon || !writable(daemon, held, sessionId)) return;
  held.sendingDraft = origin;
  const valid = () => writable(daemon, held, sessionId) && held.sendingDraft === origin && held.draftOrigin === origin;
  void transmitCommand(daemon, { type: "draft", session_id: sessionId, text, attachments, origin, base }, valid)
    .catch(() => false).then((sent) => {
      if (sent || held.sendingDraft !== origin) return;
      held.sendingDraft = undefined;
      if (!writable(daemon, held, sessionId)) return;
      if (held.draftOrigin !== origin) sendDraft(sessionId, held);
      else showError(sessionId, t.chat.queueOffline);
      held.draftSettled?.();
    });
}

function settleDraft(id: string, held: Track) {
  if (held.unsentDraft === null) return;
  held.unsentDraft = null;
  held.moving = held.resumeFiles = false;
  held.editOwner = undefined;
  held.draftOrigin = undefined;
  void removeEdit(id).catch(() => { if (tracks.get(id) === held) showError(id, t.chat.draftStorage); });
  pendingEdit(id, false);
}

/** A detached machine cannot acknowledge a draft. Only its author may
 * discard the unsent edit and pending uploads on this device. */
export function discardLocalDraft(id: string) {
  const held = tracks.get(id);
  if (!held || held.unsentDraft === null || reachable(id)) return;
  window.clearTimeout(held.draftTimer);
  settleDraft(id, held);
  held.conflict = undefined;
  dropPending(id);
  showDraft(id, "", []);
  if (held.machineId) closeIfDone(id, held);
  else releaseView(id, held);
}

function resumeFiles(id: string, held: Track, remote = content.views[id]?.draftFiles ?? []) {
  if (!held.resumeFiles || held.moving || held.blocked || held.conflict) return;
  held.resumeFiles = false;
  reconcileDraftFiles(id, remote);
  // Reconciliation may replace the last stored placeholder with a remote
  // file. Retry only after the reactive store has committed both changes.
  window.setTimeout(() => { if (tracks.get(id) === held) sendDraft(id, held); }, 0);
  setContent((state) => {
    const view = state.views[id];
    const files = new Map(view.draftFiles.map((file) => [file.marker, file]));
    for (const file of remote) if (!files.has(file.marker)) files.set(file.marker, file);
    view.draftFiles = [...files.values()];
  });
}

function receiveDraft(
  sessionId: string, held: Track, origin: string, text: string, attachments: Attachment[], opened = false,
): void {
  const own = origin === held.sendingDraft;
  const empty = !text.trim() && !attachments.length;
  const unchanged = held.draftBase === undefined ? empty : held.draftBase === origin;
  if (!opened && unchanged && !own) return;
  held.draftBase = origin;
  held.sendingDraft = undefined;
  held.sharedDraft = !empty;
  if (!empty && consuming(sessionId, held)) return;
  if (held.moving && held.unsentDraft) {
    held.conflict = { text, attachments, moved: true };
    setContent((draft) => { draft.views[sessionId].conflict = { text, attachments, moved: true }; });
    return;
  }
  if (origin === held.draftOrigin) {
    // Replace earlier paths even when the new file has the same marker.
    // Only retire local previews after this exact revision was accepted.
    if (held.resumeFiles || attachments.length) {
      showDraft(sessionId, text, attachments, false);
      keepReferenced(sessionId, text, new Set(attachments.map((file) => file.marker)));
    }
    settleDraft(sessionId, held);
    return;
  }
  // A clear from another device (often after sending) has no competing
  // content. Keep typing against its new revision, including pending uploads.
  if (empty && held.unsentDraft !== null) {
    if (held.conflict) {
      held.conflict = undefined;
      setContent((state) => { state.views[sessionId].conflict = undefined; });
    }
    if (held.unsentDraft) {
      resumeFiles(sessionId, held, attachments);
      sendDraft(sessionId, held);
    } else {
      settleDraft(sessionId, held);
    }
    return;
  }
  if (held.unsentDraft !== null && (own || unchanged) && !held.conflict) {
    sendDraft(sessionId, held);
    return;
  }
  if (held.unsentDraft) {
    held.conflict = { text, attachments };
    persistDraft(sessionId, held);
    setContent((state) => {
      const view = state.views[sessionId];
      if (view.conflict) reconcile({ text, attachments })(view.conflict);
      else view.conflict = { text, attachments };
    });
    return;
  }
  settleDraft(sessionId, held);
  held.conflict = undefined;
  setContent((state) => { state.views[sessionId].conflict = undefined; });
  keepReferenced(sessionId, text);
  showDraft(sessionId, text, attachments);
}

export function resolveDraft(sessionId: string, local: boolean): void {
  const held = tracks.get(sessionId);
  if (!held?.conflict) return;
  const { text, attachments } = held.conflict;
  held.conflict = undefined;
  setContent((state) => { state.views[sessionId].conflict = undefined; });
  if (local) {
    held.editOwner = undefined;
    held.moving = false;
    resumeFiles(sessionId, held, attachments);
    sendDraft(sessionId, held);
  } else {
    settleDraft(sessionId, held);
    dropPending(sessionId);
    showDraft(sessionId, text, attachments);
  }
}

export function unsyncedText(): string {
  const lines = Array.from(tracks.values(), (held) => held.unsentDraft);
  return lines.concat(savedCopies().map((copy) => copy.edit.text)).filter(Boolean).join("\n\n");
}

/** Offline drafts may wait for their machine across an update, once
 * their text and local attachment bytes are safely on this device. */
export function readyToRestart(): boolean {
  for (const held of tracks.values()) {
    if (held.writing || held.posting || held.requestsInFlight || held.editTimer !== undefined) return false;
  }
  return editsSaved();
}

export function draftsSynced(): boolean {
  return !hasNoteDrafts() && !savedCopies().length && !Array.from(tracks.values()).some((held) => held.unsentDraft !== null || held.writing);
}

export function resumeDraft(sessionId: string): void {
  const held = tracks.get(sessionId);
  if (held) sendDraft(sessionId, held);
}

function showDraft(sessionId: string, text: string, saved?: Attachment[], remote = true): void {
  const files = saved?.map((file, index) => ({ ...file, marker: file.marker || `【${file.name} · ${index + 1}】` }));
  if (remote && files) text += files.filter((file) => !text.includes(file.marker)).map((file) => file.marker).join("");
  setContent((draft) => {
    const view = draft.views[sessionId];
    if (remote && (view.draft !== text || files?.length !== view.draftFiles.length)) {
      view.remoteDraft = (view.remoteDraft ?? 0) + 1;
    }
    view.draft = text;
    if (files) draft.views[sessionId].draftFiles = files;
  });
}

/** The daemon's complaint about a session, or none once the user acts again. */
function showError(sessionId: string, text: string): void {
  setContent((draft) => {
    draft.views[sessionId].error = text;
  });
}

/** Asks the daemon for what the view does not hold, once what the device
 *  kept is in it. */
export function syncSession(sessionId: string): void {
  const held = tracks.get(sessionId);
  const restored = held?.restored;
  if (!held || !restored || held.subscribed || held.delivering) return;
  // Stop and live questions cannot wait indefinitely for disk. A late
  // cache read may still advance this stream to a verified cursor.
  held.ready ??= new Promise<void>((resolve) => {
    const timeout = window.setTimeout(resolve, 600);
    void restored.then(() => {
      window.clearTimeout(timeout);
      resolve();
    });
  });
  void held.ready.then(() => {
    if (tracks.get(sessionId) !== held || !held.machineId || held.restored !== restored ||
        held.subscribed || held.delivering || !daemons.get(held.machineId)?.online) return;
    if (!warm.has(sessionId)) {
      for (const id of warm) {
        const other = tracks.get(id);
        if (other?.machineId === held.machineId) pauseReplay(id, other);
      }
    } else if (held.requested) {
      if (!hasPending(sessionId, held) && !warmSlot(held.machineId)) return;
    } else if (!hasPending(sessionId, held)) {
      if (!held.seq && !held.history) {
        schedulePreload();
        return suspendSession(sessionId);
      }
      for (const other of tracks.values()) {
        if (other.machineId === held.machineId && catchingUp(other) && other.subscribed) return;
      }
    }
    const after = Math.max(held.seq, held.history?.through ?? 0);
    if (!subscribe(sessionId, held, held.machineId, after)) {
      setContent((draft) => { draft.views[sessionId].syncing = false; });
    }
  });
}

// A local parent is a hint, never the new thread's own replay cursor.
function parentOf(held: Track, machine: string): ForkPrefix | undefined {
  const source = held.forkedFrom;
  if (!source || held.recovering || typeof structuredClone !== "function") return;
  const parent = tracks.get(source);
  if (!parent || parent === held || parent.owner !== machine || !parent.seq ||
      parent.pending.size || parent.recovering || !content.views[source]?.loaded) return;
  return { source, through: parent.seq, len: parent.ords.size };
}

function subscribe(id: string, held: Track, machine: string, after: number, remaining?: string[]) {
  const stream = openStream(machine);
  const keys = remaining ?? (held.delivering ? [...held.delivering]
    : receiptKeys(id, machine, content.views[id]?.confirmed));
  const pending = keys.slice(0, RECEIPT_LIMIT);
  const background = held.delivering ? held.deliveryDraft ? "draft" : "receipts" : undefined;
  // Keep old bytes separate from live authority. A fresh order is
  // required before a queue entry can retire an outbox message.
  const retained = held.owner === machine ? held.queued ?? held.retained : undefined;
  const queue: string[] = [];
  if (retained && !background) {
    for (const item of retained.values()) {
      if (item.revision) queue.push(item.revision);
      if (queue.length === 512) break;
    }
  }
  const side = held.owner === machine ? content.views[id]?.side?.revision ?? null : null;
  const files = held.owner === machine ? content.views[id]?.hiddenFiles?.revision ?? null : null;
  const fork = !background && !after ? parentOf(held, machine) : undefined;
  const sent = send(id, { type: "open", session_id: id, stream, after, background,
    retained: !background && (queue.length || side || files !== null || fork) ? { queue, side, files, fork } : undefined,
    pending: pending.length ? pending : undefined });
  if (!sent) {
    closeStream(machine, stream);
    return false;
  }
  // Open replaces the old reader on this connection. Only close its
  // local lanes after the replacement has been sent.
  if (held.stream) closeStream(machine, held.stream);
  held.stream = stream;
  const posting = daemons.get(machine)?.posting;
  held.checking = pending.length ? new Set(pending.filter((key) => !posting?.has(key))) : undefined;
  held.moreReceipts = keys.length > RECEIPT_LIMIT ? keys.slice(RECEIPT_LIMIT) : undefined;
  held.retained = retained;
  held.remoteFiles = held.queued = held.uploads = held.forms = undefined;
  setContent((draft) => {
    const view = draft.views[id];
    view.controlsReady = false;
    if (!background) {
      view.syncing = true;
      delete view.syncError;
    }
  });
  held.subscribed = true;
  held.requested = false;
  held.awaiting = true;
  return sent;
}

/** Fills a view that holds nothing yet with what the device kept. */
function restore(sessionId: string, held: Track, kept: Restored): void {
  if (tracks.get(sessionId) !== held || !held.machineId || !canRestore(held)) return;
  if (!fits(held, kept.items, kept.items.length)) return;
  // A newer partial replay cannot be shown until its final page arrives.
  // Keep it for reconnect, but let the reader see the complete local copy.
  const after = kept.replay?.through ?? kept.seq;
  const ahead = after > (held.history?.through ?? 0);
  if (ahead && held.subscribed && held.stream) {
    if (!subscribe(sessionId, held, held.machineId, after)) return;
  }
  if (ahead) {
    held.history = kept.replay;
    if (kept.preview) showPreview(sessionId, held, kept.preview);
  }
  // A rewind can leave a valid nonzero base with no remaining rows.
  held.seq = held.cached = kept.seq;
  if (!kept.items.length) return;
  place(sessionId, held, kept.items, false);
  held.unkept.clear();
  window.clearTimeout(held.keepTimer);
  held.keepTimer = undefined;
  held.preview = undefined;
  setContent((draft) => {
    draft.views[sessionId].loaded = true;
    delete draft.views[sessionId].preview;
  });
}

/** Keeps a session on the device as it is shown, shortly after it changed. */
function keepSoon(sessionId: string, held: Track): void {
  held.keepTimer ??= window.setTimeout(() => keep(sessionId, held), KEEP_DELAY);
}

let cacheJobs = 0;
let cacheBytes = 0;

// Cache only a screenful, without copying large attachments, tool rows
// or the full text of an oversized response. Keep user messages intact.
function tailOf(id: string, held: Track): Item[] | undefined {
  const len = held.ords.size;
  if (held.bytes < 1 << 20 && len < 1000) return;
  const rows: Item[] = [];
  const current = content.views[id]?.items;
  let left = 14 << 10;
  for (let ord = len - 1; ord >= Math.max(0, len - 256) && rows.length < 6; ord--) {
    const row = held.unkept.get(ord) ?? current?.[ord];
    if (!row || row.parent) continue;
    const { body } = row;
    if (body.kind !== "user" && body.kind !== "agent" && body.kind !== "notice" && body.kind !== "dispatch") continue;
    let item: Item;
    if ((body.kind === "agent" || body.kind === "notice") && body.text.length > 1800) {
      const { id, seq, at, parent } = row;
      item = { id, seq, ord, at, parent, body: { ...body, text: body.text.slice(0, 1800) + "…" } };
    } else {
      if (held.sizes[ord] > left) break;
      item = snapshot(row);
    }
    left -= itemSize(item);
    if (left < 0) break;
    rows.push(item);
  }
  return rows.reverse();
}

function keep(sessionId: string, held: Track, evict = false): void {
  window.clearTimeout(held.keepTimer);
  held.keepTimer = undefined;
  if (tracks.get(sessionId) !== held || !held.owner) return;
  if (held.pending.size || held.saving) return evict ? undefined : keepSoon(sessionId, held);
  // A later write can advance the saved cursor only after this transaction
  // commits. While it runs, edits to the same rows enter a fresh set.
  const pending = held.unkept;
  let bytes = 0;
  for (const ord of pending.keys()) bytes += held.sizes[ord] ?? 0;
  if (cacheJobs >= 4 || (cacheJobs > 0 && cacheBytes + bytes > WARM_BYTES)) {
    if (!evict) keepSoon(sessionId, held);
    return;
  }
  const changed = Array.from(pending.values());
  const preview = tailOf(sessionId, held);
  held.unkept = new Map();
  held.saving = true;
  cacheJobs++;
  cacheBytes += bytes;
  void cacheFinished(sessionId, held.unkept, pending, bytes, held.seq,
    writeSession(sessionId, held.owner, held.seq, held.ords.size, held.bytes, changed, held.cached ?? 0, preview));
}

// Retain only the writes while the database is busy, never a Track or view.
async function cacheFinished(
  id: string, dirty: Map<number, Item>, pending: Map<number, Item>, bytes: number, seq: number, writing: Promise<CacheWrite>,
): Promise<void> {
  const saved = await writing;
  cacheJobs--;
  cacheBytes -= bytes;
  const held = tracks.get(id);
  if (!held || held.unkept !== dirty) return;
  held.saving = false;
  if (saved === "newer") return;
  if (saved === "saved") held.cached = seq;
  else if (saved === "missing") {
    // A different window evicted this base. Capture the current version,
    // including changes made while the previous write was in flight.
    setContent((draft) => {
      for (const item of draft.views[id].items) changedRow(held, item);
    });
    keepSoon(id, held);
  } else for (const [ord, item] of pending) {
    if (ord < held.ords.size && !dirty.has(ord)) dirty.set(ord, item);
  }
}

// Persist only complete pages, separately from the readable transcript.
// A fast replay finishes without writing a duplicate copy.
function checkpoint(id: string, held: Track) {
  if (held.checkpoint === undefined) return;
  window.clearTimeout(held.checkpoint);
  held.checkpoint = undefined;
  if (tracks.get(id) !== held || !held.history || !held.owner) return;
  const preview = !held.seq && held.preview?.source !== "pairing" ? held.preview?.rows : undefined;
  void saveReplay(id, held.owner, held.seq, held.history, preview);
}

// Invalidate both scheduled writes and missing-base retries. The next
// actual edit can build a new base without closing the visible transcript.
onClearDownloads(() => {
  clearPreviews();
  for (const [id, held] of tracks) {
    flush(id, held);
    window.clearTimeout(held.checkpoint);
    window.clearTimeout(held.keepTimer);
    held.checkpoint = held.keepTimer = held.cached = undefined;
    held.unkept = new Map();
    held.saving = false;
  }
});

/** Keeps every session now: the page may not live to see a timer. */
function keepAll(): void {
  for (const [sessionId, held] of tracks) {
    flush(sessionId, held);
    if (held.keepTimer !== undefined) keep(sessionId, held);
    checkpoint(sessionId, held);
  }
}
window.addEventListener("pagehide", keepAll);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) {
    // The previous pass consumed its candidates. Include sessions visited since then.
    if (locate) preloadRecent(locate);
    return;
  }
  clearPreviews();
  for (const id of warm) {
    warm.delete(id);
    closeIfDone(id, tracks.get(id)!);
  }
  keepAll();
});

function receive(machineId: string, message: DaemonToClient): void {
  if (!("session_id" in message) || !message.session_id) return;
  const sessionId = message.session_id;
  const held = tracks.get(sessionId);
  if (message.type === "delivered") {
    const current = held?.machineId === machineId && !held.delivering &&
      (message.stream === undefined || message.stream === held.stream);
    const checked = current && message.stream !== undefined ? held.checking : undefined;
    if (current) {
      const accepted = new Set(message.keys);
      const sent = catchingUp(held) ? outgoingOf(sessionId).filter((q) => q.machineId === machineId &&
        accepted.has(q.key) && !held.ords.has(q.key) && !held.queued?.has(q.key)) : [];
      if (sent.length || content.views[sessionId]?.confirmed) setContent((draft) => {
        const view = draft.views[sessionId];
        const confirmed = view.confirmed ??= [];
        for (let i = confirmed.length - 1; i >= 0; --i) {
          const { key } = confirmed[i];
          if (message.withdrawn.includes(key) || checked?.has(key) && !accepted.has(key)) confirmed.splice(i, 1);
        }
        for (const entry of sent) confirmed.push({ key: entry.key, text: messageCopy(entry).slice(0, 512) });
        if (!confirmed.length) delete view.confirmed;
      });
    }
    if (message.keys.length || message.withdrawn.length) {
      const retired = new Set(message.keys.concat(message.withdrawn));
      const posting = daemons.get(machineId)?.posting;
      for (const key of retired) posting?.delete(key);
      release(sessionId, retired, machineId, checked);
    }
  } else if (message.type === "error" && message.key) daemons.get(machineId)?.posting.delete(message.key);
  if (held?.machineId !== machineId) return;
  if ("stream" in message && message.stream !== undefined && message.stream !== held.stream) return;
  if (held.awaiting && (message.type === "append" || message.type === "upsert" ||
    message.type === "cut")) return;
  // The end of a turn can change the files and the memory setting itself.
  // Let the panel's refresh supersede a read that started during the turn.
  if (held.memory && message.type === "attention" &&
    (message.state === "idle" || message.state === "error") && content.views[sessionId]?.state !== "idle") {
    held.memory = undefined;
  }
  switch (message.type) {
    case "append": {
      const ord = held.ords.get(message.item_id);
      if (ord === undefined) return resync(sessionId, held);
      held.seq = Math.max(held.seq, message.seq);
      held.pending.set(ord, { text: (held.pending.get(ord)?.text ?? "") + message.text, seq: message.seq });
      // Text arrives faster than the screen refreshes: show it once a frame.
      frame ||= requestAnimationFrame(flushAll);
      break;
    }
    case "upsert": {
      const { items } = message;
      const last = items.at(-1);
      if (!last || !fits(held, items, Math.max(held.ords.size, last.ord + 1))) return resync(sessionId, held);
      place(sessionId, held, items, true);
      break;
    }
    case "cut":
      cut(sessionId, held, message.len);
      break;
    case "attention": {
      const first = held.control !== held.stream;
      held.observed = { turn: message.turn, busy: message.state === "running" || message.state === "needs_input" };
      if (first) {
        held.control = held.stream;
        drainWaiting(sessionId, held);
        if (held.remoteFiles) sendDraft(sessionId, held);
      }
      setContent((draft) => {
        const view = draft.views[sessionId];
        view.runId = message.run_id;
        view.historyEnd = message.history_end;
        view.state = message.state;
        view.through = message.through;
        view.controlsReady = !!held.forms;
        view.blocking = message.blocking;
        view.defaultModel = message.default_model;
        view.activeModel = message.active_model;
        Object.assign(view.usage, message.usage);
      });
      break;
    }
    case "controls": {
      const hidden = message.hidden_files;
      if (hidden?.revision) void asset<FileSelection>(sessionId, machineId, "hidden", "").write(hidden);
      const first = !held.forms;
      const known = held.forms ?? new Map<number, Item>();
      for (const item of message.items) known.set(item.seq, item);
      const items = message.order.map((seq) => known.get(seq));
      if (!items.every((item) => !!item)) return resync(sessionId, held);
      held.forms = new Map(items.map((item) => [item.seq, item]));
      held.formBytes = items.reduce((n, item) => n + itemSize(item), 0);
      keepAnswers(sessionId, new Set(items.map((item) => item.id)), first);
      setContent((draft) => {
        const view = draft.views[sessionId];
        view.controlsReady = held.control === held.stream;
        if (hidden && view.hiddenFiles) Object.assign(view.hiddenFiles, hidden);
        else if (hidden) view.hiddenFiles = hidden;
        if (message.commands || first) {
          view.commandRun = message.run_id;
          view.commands = message.commands;
        }
        const rows = items.map((item) => ({ ...item, fresh: false }));
        if (view.attention) reconcile(rows, "id")(view.attention);
        else view.attention = rows;
      });
      break;
    }
    case "inherited": {
      const parent = parentOf(held, machineId);
      const { source, through, len } = message.prefix;
      if (!held.awaiting || held.seq || held.history || !parent || parent.source !== source ||
          parent.through !== through || !Number.isSafeInteger(len) || len <= 0 || len > parent.len) {
        return resync(sessionId, held);
      }
      const rows = snapshot(content.views[source].items);
      if (rows.length < len) return resync(sessionId, held);
      const history = new History();
      history.inherit(rows, len);
      if (history.through > through) return resync(sessionId, held);
      held.history = history;
      break;
    }
    case "preview":
      showPreview(sessionId, held, message.items, "live");
      break;
    case "history": {
      if (!held.history) {
        held.history = new History();
        setContent((draft) => { draft.views[sessionId].syncing = true; });
      }
      held.history.stage(message.items);
      if (warm.has(sessionId)) {
        for (const other of tracks.values()) {
          if (other.machineId === machineId && !other.closing && other.subscribed && catchingUp(other)) {
            pauseReplay(sessionId, held);
            break;
          }
        }
      }
      held.checkpoint ??= window.setTimeout(() => checkpoint(sessionId, held), 3000);
      break;
    }
    case "opened": {
      const initial = held.awaiting;
      schedulePreload();
      if (held.history) message.items = held.history.finish(message.items, message.len);
      else message.items.sort((a, b) => a.ord - b.ord);
      if (!fits(held, message.items, message.len)) return rejectCursor(sessionId, held, machineId);
      held.history = undefined;
      window.clearTimeout(held.checkpoint);
      held.checkpoint = undefined;
      if (initial) void acceptHistory(sessionId);
      // Even an empty live snapshot supersedes a slow disk read. A later
      // open for receipts must not make that restore eligible again.
      if (!held.seq) held.restored = Promise.resolve();
      held.awaiting = false;
      held.estimate = undefined;
      held.preview = undefined;
      setContent((draft) => {
        const view = draft.views[sessionId];
        view.loaded = true;
        delete view.preview;
        // Receipts bridge only the replay. A different device may have
        // withdrawn a prompt between two coalesced queue snapshots.
        delete view.confirmed;
        delete view.syncError;
        view.syncing = false;
      });
      // The session was rewound while this device was away.
      cut(sessionId, held, message.len);
      place(sessionId, held, message.items, false);
      held.recovering = false;
      if (!initial) break;
      resumeVisits(machineId);
      if (outgoingOf(sessionId).some((q) => q.machineId !== machineId)) {
        held.uploads = { items: message.items, len: message.len };
      }
      break;
    }
    case "side":
      held.sideBytes = message.side ? 2 * (message.side.question.length + (message.side.answer?.length ?? 0)
        + message.side.problem.length + message.side.cwd.length) : 0;
      setContent((draft) => {
        const view = draft.views[sessionId];
        if (message.side && view.side) Object.assign(view.side, message.side, { revision: message.revision });
        else view.side = message.side && { ...message.side, revision: message.revision };
      });
      break;
    case "delivered": {
      if (message.stream === undefined) break;
      if (held.delivering && !held.deliveryDraft) deliveryReady(sessionId, held);
      if (!held.checking) break;
      const posting = daemons.get(machineId)?.posting;
      const failed = new Set<string>();
      for (const entry of outgoingOf(sessionId)) {
        if (!held.checking.has(entry.key) || entry.failed || posting?.has(entry.key)) continue;
        if (entry.posted) failed.add(entry.key);
        else if (entry.machineId === held.owner) post(held, entry.key, machineId);
      }
      if (failed.size) refused(failed);
      held.checking = undefined;
      break;
    }
    case "draft": {
      const opening = !held.remoteFiles;
      held.remoteFiles = message.attachments;
      if (opening && held.delivering) deliveryReady(sessionId, held);
      receiveDraft(sessionId, held, message.origin, message.text, message.attachments, opening);
      if (opening) resumeFiles(sessionId, held, message.attachments);
      break;
    }
    case "queue": {
      const known = held.queued ?? held.retained ?? new Map<string, Queued>();
      for (const item of message.added) known.set(item.id, item);
      const queue = message.order.map(({ id, mode, delivery }) => {
        const item = known.get(id);
        if (!item || item.route?.mode === mode && item.delivery === delivery) return item;
        const route = item.route && mode ? { ...item.route, mode } : item.route;
        return { ...item, route, delivery };
      });
      if (!queue.every((item) => !!item)) return resync(sessionId, held);
      setQueue(sessionId, held, queue);
      break;
    }
    case "error": {
      if (message.stream !== undefined && held.delivering) return retryDelivery(sessionId, held);
      if (message.stream !== undefined && message.text === "history_ahead") {
        return rejectCursor(sessionId, held, machineId);
      }
      if (message.stream !== undefined) {
        const retry = !held.awaiting && !held.closing && performance.now() >= (held.reopened ?? 0);
        schedulePreload();
        held.history = undefined;
        closeStream(machineId, message.stream);
        endStream(sessionId, held);
        send(sessionId, { type: "close", session_id: sessionId });
        resumeVisits(machineId);
        setContent((draft) => {
          const view = draft.views[sessionId];
          view.syncing = false;
          view.syncError = message.text;
        });
        // A storage fault retires the daemon's session task. Reopen from
        // its last durable cursor without resending the failed action.
        if (retry) {
          held.reopened = performance.now() + 5000;
          syncSession(sessionId);
        }
      } else showError(sessionId, message.text === "draft_changed" ? t.chat.staleDraft :
        message.text === "run_changed" ? t.session.stale : message.text);
      if (message.key && outgoingOf(sessionId).some((q) => q.key === message.key && q.machineId === machineId)) {
        refused(message.key);
        sendDraft(sessionId, held);
      } else held.sendingDraft = undefined;
      break;
    }
  }
  // Restored attachments can belong to any of the three independent
  // streams. Reconcile only once their snapshots refer to this machine.
  if (held.uploads && held.remoteFiles && held.queued) {
    restoreUploads(machineId, { ...held.uploads, session_id: sessionId, draft_files: held.remoteFiles,
      queue: held.queued.values() }, content.views[sessionId]);
    held.uploads = undefined;
  }
  checkMoreReceipts(sessionId, held, machineId);
  if (!held.sendingDraft && (message.type === "draft" || message.type === "opened" || message.type === "error")) {
    held.draftSettled?.();
  }
  if (held.closing) {
    if (warm.has(sessionId)) trimWarm();
    if (held.machineId) closeIfDone(sessionId, held);
  }
}

// Open replaces the thread's sole subscription. Let the initial snapshots
// finish before checking another batch from the committed replay cursor.
function checkMoreReceipts(id: string, held: Track, machine: string) {
  if (!held.moreReceipts || held.checking || catchingUp(held) || held.control !== held.stream ||
      !held.forms || !held.remoteFiles || !held.queued) return;
  const posting = daemons.get(machine)?.posting;
  const pending = new Set(receiptKeys(id, machine));
  const keys = held.moreReceipts.filter((key) => pending.has(key) && !posting?.has(key));
  held.moreReceipts = undefined;
  if (keys.length) subscribe(id, held, machine, held.seq, keys);
}

function clearConfirmed(view: SessionView, held: Track) {
  const list = view.confirmed;
  if (!list) return;
  for (let i = list.length - 1; i >= 0; --i) {
    if (held.ords.has(list[i].key) || held.queued?.has(list[i].key)) list.splice(i, 1);
  }
  if (!list.length) delete view.confirmed;
}

function setQueue(sessionId: string, held: Track, queue: Queued[]): void {
  held.retained = undefined;
  held.queueBytes = queueSize(queue);
  held.queued = new Map(queue.map((entry) => [entry.id, entry]));
  if (held.queued.size) release(sessionId, held.queued);
  setContent((draft) => {
    const view = draft.views[sessionId];
    if (view.queue.length === queue.length && view.queue.every((item, at) =>
      item.id === queue[at].id && item.revision && item.revision === queue[at].revision)) {
      for (let i = 0; i < queue.length; i++) {
        const entry = view.queue[i], next = queue[i];
        entry.delivery = next.delivery;
        if (entry.route && next.route) entry.route.mode = next.route.mode;
      }
    } else reconcile(queue, "id")(view.queue);
    clearConfirmed(view, held);
  });
}

// Only streamed text modifies a row in place.
function changedRow(held: Track, row: ViewItem) {
  const { fresh: _, ...item } = snapshot(row);
  held.unkept.set(item.ord, item);
}

function measureItem(held: Track, item: Item): void {
  const size = itemSize(item);
  held.bytes += size - (held.sizes[item.ord] ?? 0);
  held.sizes[item.ord] = size;
}

/** A rewind can replace the tail. Validate the whole page before applying
 *  even the first row, including on a retry after a damaged snapshot. */
function fits(held: Track, items: Item[], len: number): boolean {
  let next = Math.min(held.ords.size, len);
  let last = -1;
  const ids = new Set<string>();
  for (const item of items) {
    const at = held.ords.get(item.id);
    if (!Number.isSafeInteger(item.ord) || item.ord <= last || item.ord > next || item.ord >= len ||
        ids.has(item.id) || (at !== undefined && at < len && at !== item.ord)) return false;
    if (item.ord === next) next++;
    ids.add(item.id);
    last = item.ord;
  }
  return next === len;
}

// Approximate a screen before mounting any Markdown. Let pageBoundary
// round the result to a complete turn, even for a single oversized reply.
export function pageBefore(id: string, end: number, limit: number) {
  const sizes = tracks.get(id)?.sizes;
  const first = Math.max(0, end - limit);
  let bytes = 0;
  for (let i = end - 1; i >= first; i--) {
    bytes += sizes?.[i] ?? 0;
    if (bytes >= 32 << 10) return Math.min(end - 1, i + 1);
  }
  return first;
}

export function pageBoundary(id: string, first: number, at: number, next?: number) {
  void content.views[id]?.rev;
  return tracks.get(id)?.steps.boundary(first, at, next) ?? next ?? first;
}

export function pageOf(id: string, from: number, to: number, first: number) {
  const held = tracks.get(id);
  return readAll(id, (items) => held ? held.steps.page(items, from, to, held.ords, first) :
    { items: [], parts: new Map(), earlier: [] });
}

export function childPages(id: string, visible: ViewItem[]) {
  return readAll(id, (items) => tracks.get(id)?.steps.inside(items, visible));
}

// A long turn can span several virtual pages. Only its final top-level
// answer gets the totals, even while an earlier page is on screen.
export function answerFacts(id: string, ord: number) {
  const view = content.views[id];
  if (!view) return;
  const next = lowerBound(view.turns, ord + 1);
  const end = view.turns[next] ?? view.items.length;
  if (!next) return;
  const prompt = view.items[view.turns[next - 1]]?.body;
  if (prompt?.kind !== "user" || !prompt.stats) return;
  const stats = tracks.get(id)?.steps.lastAnswer(end) === ord ? prompt.stats : undefined;
  const context = prompt.stats.contexts?.[ord];
  return stats || context ? { stats, context } : undefined;
}

export function answerStats(id: string, ord: number) {
  return answerFacts(id, ord)?.stats;
}

export function answerPreview(id: string, ord: number): string {
  const view = content.views[id];
  if (!view) return "";
  void view.rev;
  const end = view.turns[lowerBound(view.turns, ord + 1)] ?? view.items.length;
  return tracks.get(id)?.steps.preview(view.items, ord + 1, end) ?? "";
}

function record(sessionId: string, held: Track, item: Item) {
  measureItem(held, item);
  held.ords.set(item.id, item.ord);
  held.seq = Math.max(held.seq, item.seq);
  held.unkept.set(item.ord, item);
  // A cached row is not proof of delivery. Wait for a receipt or a
  // validated live snapshot before retiring a local prompt and its files.
  if (!held.awaiting && (item.body.kind === "user" || item.body.kind === "notice")) release(sessionId, item.id);
}

/** Puts items into the view by position. */
function place(sessionId: string, held: Track, items: Item[], fresh: boolean): void {
  flush(sessionId, held);
  if (!items.length) return;
  // Build long suffixes in plain memory, even when a cached prompt
  // or edits to older rows precede them. Publish each list in one write.
  const length = held.ords.size;
  const first = !fresh && (!length || items.length >= 512) ? items.findIndex((item) => item.ord >= length) : -1;
  if (first >= 0 && (!length || items.length - first >= 512)) {
    if (first) place(sessionId, held, items.slice(0, first), false);
    const rows = new Array<ViewItem>(items.length - first);
    const turns: number[] = [];
    const unanswered: number[] = [];
    for (let i = first; i < items.length; i++) {
      const item = items[i];
      held.steps.put(item, undefined, held.ords);
      record(sessionId, held, item);
      if (startsTurn(item)) turns.push(item.ord);
      if (needsReply(item)) unanswered.push(item.ord);
      rows[i - first] = { ...item, fresh };
    }
    setContent((draft) => {
      const view = draft.views[sessionId];
      clearConfirmed(view, held);
      view.items = length ? view.items.concat(rows) : rows;
      if (turns.length) view.turns = length ? view.turns.concat(turns) : turns;
      if (unanswered.length) view.unanswered = length ? view.unanswered.concat(unanswered) : unanswered;
      view.rev++;
    });
    keepSoon(sessionId, held);
    return;
  }
  setContent((draft) => {
    const shown = draft.views[sessionId].items;
    draft.views[sessionId].rev++;
    for (const item of items) {
      held.steps.put(item, shown[item.ord], held.ords);
      const prompt = startsTurn(item);
      if (prompt !== startsTurn(shown[item.ord])) {
        const turns = draft.views[sessionId].turns;
        const at = lowerBound(turns, item.ord);
        if (prompt) turns.splice(at, 0, item.ord);
        else turns.splice(at, 1);
      }
      if (item.ord < shown.length) {
        const current = shown[item.ord];
        if (current.id !== item.id) {
          // Another item took this place after the session was rewound.
          held.ords.delete(current.id);
          shown[item.ord] = { ...item, fresh };
        } else {
          current.seq = item.seq;
          current.parent = item.parent;
          // Same kind: write only the fields that changed, so only what
          // shows them is redrawn.
          if (current.body.kind === item.body.kind) {
            // The child card may still be folded. Give its growing list
            // identity before the store's lazy positional reconciliation.
            if (current.body.kind === "tool") void current.body.agent?.operations;
            if (current.body.kind === "permission" && current.body.proposal) {
              const plan = current.body.proposal;
              if (plan.action === "thread") void plan.project;
              else void plan.when.repeat;
            }
            reconcile(item.body, null)(current.body);
          } else current.body = item.body;
        }
      } else {
        shown.push({ ...item, fresh });
      }
      const open = draft.views[sessionId].unanswered;
      const index = open.indexOf(item.ord);
      if (needsReply(item)) {
        if (index < 0) open.push(item.ord);
      } else if (index >= 0) open.splice(index, 1);
      record(sessionId, held, item);
    }
    clearConfirmed(draft.views[sessionId], held);
  });
  keepSoon(sessionId, held);
}

/** Drops the items from position `len` on: the session went back to before them. */
function cut(sessionId: string, held: Track, len: number): void {
  flush(sessionId, held);
  if (held.ords.size <= len) return;
  for (const [id, ord] of held.ords) if (ord >= len) {
    held.ords.delete(id);
    held.unkept.delete(ord);
  }
  held.steps.cut(len, held.ords);
  for (const size of held.sizes.splice(len)) held.bytes -= size;
  setContent((draft) => {
    const shown = draft.views[sessionId].items;
    if (shown.length <= len) return;
    shown.splice(len);
    const turns = draft.views[sessionId].turns;
    turns.splice(lowerBound(turns, len));
    draft.views[sessionId].unanswered = draft.views[sessionId].unanswered.filter((ord) => ord < len);
    draft.views[sessionId].rev++;
  });
  keepSoon(sessionId, held);
}

function rejectCursor(id: string, held: Track, machine: string) {
  const through = Math.max(held.seq, held.history?.through ?? 0);
  void rejectHistory(id, machine, held.seq, held.ords.size, through, held.cached);
  return resync(id, held);
}

/** The view and the daemon disagree: load the session again from the start. */
function resync(sessionId: string, held: Track): void {
  // One cold retry repairs a broken cache. Never loop on a bad snapshot.
  if (held.recovering && held.machineId) {
    held.recovering = false;
    return receive(held.machineId, { type: "error", session_id: sessionId, stream: held.stream, text: t.chat.invalidPage });
  }
  held.recovering = true;
  if (held.subscribed) send(sessionId, { type: "close", session_id: sessionId });
  if (held.stream && held.machineId) closeStream(held.machineId, held.stream);
  endStream(sessionId, held);
  resetHistory(sessionId, held);
  syncSession(sessionId);
}

function resetHistory(sessionId: string, held: Track): void {
  window.clearTimeout(held.checkpoint);
  held.checkpoint = undefined;
  held.estimate = undefined;
  held.preview = undefined;
  held.history = held.control = held.forms = held.observed = held.queued = held.retained = undefined;
  held.queueBytes = held.formBytes = held.sideBytes = 0;
  window.clearTimeout(held.keepTimer);
  held.keepTimer = undefined;
  held.seq = 0;
  held.cached = undefined;
  held.ords.clear();
  held.steps.cut(0, held.ords);
  held.pending.clear();
  held.unkept = new Map();
  held.saving = false;
  held.bytes = 0;
  held.sizes.length = 0;
  setContent((draft) => {
    draft.views[sessionId].items = [];
    draft.views[sessionId].turns = [];
    draft.views[sessionId].unanswered = [];
    delete draft.views[sessionId].attention;
    delete draft.views[sessionId].controlsReady;
    delete draft.views[sessionId].hiddenFiles;
    delete draft.views[sessionId].confirmed;
    delete draft.views[sessionId].through;
    draft.views[sessionId].loaded = false;
    delete draft.views[sessionId].preview;
    draft.views[sessionId].rev++;
  });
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
    for (const [ord, { text, seq }] of held.pending) {
      const item = shown[ord];
      item.seq = seq;
      const body = item.body;
      if (body?.kind === "agent" || body?.kind === "thought") body.text += text;
      held.bytes += text.length * 2;
      held.sizes[ord] += text.length * 2;
      changedRow(held, item);
    }
  });
  held.pending.clear();
  keepSoon(sessionId, held);
}
