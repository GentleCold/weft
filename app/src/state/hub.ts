// The control plane: this device's pairing and the hub's view of machines,
// projects, presets and sessions. The hub sends a full snapshot on connect
// and changes after it, so this store is always a copy of the hub's state.
// The lists are kept on the device (lib/cache.ts), so the app starts with
// what it last knew while the hub is still on its way.

import { createEffect, createMemo, createSignal, createStore, merge, reconcile, snapshot, untrack } from "solid-js";

import {
  asset, assetScope, catalogCache, clearCache, deleteCache, onClearDownloads, pendingWork, readLists, writeLists,
  readDraftMarks, writeDraftMark,
} from "../lib/cache";
import { orderedPins, pinOrders, updatePins } from "../lib/directory";
import { deviceReader } from "../lib/credentials";
import { clientVersion } from "../lib/update";
import { t } from "../strings";
import { control, machineSecret, referenceScope, relayKey } from "../lib/cloud";
import { createLink, type Link, type LinkStatus } from "../lib/link";
import { byId, removeById, upsertById } from "../lib/list";
import { dismiss, noticePreviews, notify } from "../lib/notify";
import { createRequests } from "../lib/requests";
import type {
  Preset,
  ThreadSelection,
  ClientToHub,
  HubToClient,
  GameAction,
  Machine,
  Project,
  ProjectInput,
  Release,
  RemoteRecord,
  Session,
  SpaceIndex,
  SharedMessage,
  ThreadRevision,
} from "../proto";
import {
  beginLeave, bindDomain, currentProfile, erasePreferences, finishReplacement, forgetHub, leavePending, loadPairing,
  recordLeave, recoverDevice, reserve, type Pairing,
} from "./pairing";
import { clearAttachments } from "./attachments";
import { clearFiles } from "./files";
import { restoreOutbox, outbox, type CrossReference } from "./outbox";
import { atDevice, onPresence } from "./presence";
import { savedCopies } from "./edits";
import { clearRenderings } from "../lib/markdown";
import {
  draftMarks, restoreDraftMarks, type DraftMarks,
  ask, closeAll, draftIds, draftsSynced, disconnectMachine, forget, observeArchive, preloadRecent,
  previewRecent, restoreEdits, resumePending, resumeTerminals, selectEffort, suspendSession, type Target,
} from "./sessions";
import { closePane, closeSessionViews, closeViews, setPinnedPreview, setZoomed } from "./ui";
import { filePath } from "../lib/paths";

interface HubState {
  /** Null until this device has been paired with a hub. */
  pairing: Pairing | null;
  status: LinkStatus;
  /** Why the hub refused, when `status` is "rejected". */
  reason: string;
  /** The hub's version; "" until it has answered. */
  version: string;
  features: string[];
  /** How long the hub takes to answer, in ms; null until it has. */
  delay: number | null;
  /** True once the lists are filled: by the first snapshot, or before it
   *  with what the device kept. */
  loaded: boolean;
  machines: Machine[];
  projects: Project[];
  presets: Preset[];
  sessions: Session[];
  membership: number;
  orderRevision: Record<string, number>;
  readRevision: Record<string, number>;
  clients: Record<string, string>;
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
    features: [],
    delay: null,
    loaded: false,
    machines: [],
    projects: [],
    presets: [],
    sessions: [],
    membership: 0,
    orderRevision: {},
    readRevision: {},
    clients: {},
    release: null,
  };
}

const [raw, setHub] = createStore<HubState>(blank(null));
const projects = createMemo(() => {
  const rank = new Map<string, number>();
  for (const machine of raw.machines) (machine.project_order ?? []).forEach((id, index) => rank.set(id, index));
  const order = (project: Project) => rank.get(project.id) ?? Infinity;
  return [...raw.projects].sort((left, right) =>
    order(left) - order(right) || left.created_at - right.created_at || left.id.localeCompare(right.id));
});
// Subscribe once to changes to membership. The values are live store
// entries, so individual rows still follow titles, state and unread marks.
const roster = createMemo(() => {
  raw.membership;
  return untrack(() => new Map(raw.sessions.map((session, index) => [session.id, { session, index }])));
});
// A relative search result and the absolute tree entry identify the same
// live file. Never rewrite a historical Git path or a path in a request.
export function sessionFile(id: string, path: string) {
  return untrack(() => filePath(roster().get(id)?.session.cwd, path));
}

const assetOwner = (id: string) => untrack(() => byId(hub.presets, sessionOf(id)?.preset_id)?.machine_id);

export function fileKey(id: string, path: string) {
  return assetScope(id, assetOwner(id) ?? "", "file", sessionFile(id, path));
}

export function sessionAsset<T>(id: string, kind: string, path: string) {
  const owner = assetOwner(id);
  if (owner) return asset<T>(id, owner, kind, sessionFile(id, path));
}

export function sessionOf(id?: string | null): Session | undefined {
  return id ? roster().get(id)?.session : undefined;
}

const sessions = createMemo(() => Array.from(roster().values(), ({ session }) => session));
export const hub = merge(raw, {
  get projects() { return projects(); },
  get sessions() { return sessions(); },
});

// A revoked machine retains its index for recovery, including sessions
// without a composer. Leave offline machines alone: they can reconnect.
const detached = createMemo(() => {
  const machines = new Set(raw.machines.filter((m) => !m.endpoint).map((m) => m.id));
  const presets = new Set(raw.presets.filter((preset) => machines.has(preset.machine_id)).map((preset) => preset.id));
  const all = roster();
  return untrack(() => {
    const ids = new Set<string>();
    for (const [id, { session }] of all) if (presets.has(session.preset_id)) ids.add(id);
    return ids;
  });
});
export const missingMessages = createMemo(() => {
  if (!outbox.list.length) return [];
  return outbox.list.filter((entry) => !roster().has(entry.sessionId) || detached().has(entry.sessionId));
});
export const missingDrafts = createMemo(() => {
  const local = draftIds();
  if (!local.length || !raw.loaded) return [];
  const absent = detached();
  return local.flatMap((id) => {
    const session = roster().get(id)?.session;
    return !session || absent.has(id) ? [{ id, title: session?.title ?? "" }] : [];
  });
});
export const recoveryCount = () => missingMessages().length + missingDrafts().length + savedCopies().length;

export const stopRemote = ({ ticket }: RemoteRecord) => editIndex((request_id) => ({
  type: "stop_remote", job: ticket.request.request_id, challenge: ticket.challenge, request_id,
}));

export const [approvals, setApprovals] = createSignal<Extract<HubToClient, { type: "device_approvals" }>>();
export const [hubError, setHubError] = createSignal("");
// An in-app interruption follows the live catalog, independently of OS notifications.
const [threadNotice, reportNotice] = createSignal<{ id: string; ticket: string }>();
export { threadNotice };

export function threadRevision(session: Session): ThreadRevision {
  return { id: session.id, run_id: session.run_id, archive_seen: session.archive_revision ?? 0 };
}

// Only the paired client can authorize the two daemons. The Hub never
// receives the prompt id, the marker or the selected passage.
async function linkThreads(prompt: string, selections: CrossReference[]) {
  const links = selections.map(({ from, to, source, target, marker, collaborate }) => ({
    from, to, source, target, collaborate: collaborate === true && marker === target.id,
    scope: referenceScope(source.id, prompt, marker),
  }));
  const { error } = await request((request_id) => ({ type: "link_threads", request_id, links }), "config_saved");
  return error === "limit" ? t.thread.referenceLimit : error ? t.thread.referenceChanged : undefined;
}

function currentRevision(id: string) {
  const session = sessionOf(id);
  if (!session || session.archived) throw new Error(t.side.changed);
  return threadRevision(session);
}

export function confirmAccess(thread: ThreadRevision): void {
  link?.send({ type: "confirm_access", ...thread });
}

async function editIndex(action: (request_id: string) => ClientToHub) {
  try {
    const { error } = await request(action, "config_saved");
    if (!error) return true;
    setHubError(error === "busy" ? t.side.busy : error === "in_use" ? t.side.inUse :
      error === "update_daemon" ? t.side.updatePurge : t.side.changed);
  } catch {
    setHubError(t.link.hubOffline);
  }
  return false;
}

export const removeConfig = (id: string) => editIndex((request_id) => ({ type: "remove_config", request_id, id }));
export const deleteArchived = (id: string, stamp: string) =>
  editIndex((request_id) => ({ type: "delete_archived", request_id, id, stamp }));

function applyMachineOrder(machines: Machine[], ids: string[]) {
  // Sort the live list so an in-flight move can never drop a new machine.
  const rank = new Map(ids.map((id, index) => [id, index]));
  machines.sort((a, b) => (rank.get(a.id) ?? ids.length) - (rank.get(b.id) ?? ids.length));
}

export function orderMachines(ids: string[]): void {
  if (!link?.send({ type: "order_machines", ids })) return void setHubError(t.link.hubOffline);
  setHub((draft) => applyMachineOrder(draft.machines, ids));
}

export function orderPins(ids: string[], current: Session[]): void {
  if (hub.status !== "online") return void setHubError(t.link.hubOffline);
  const orders = pinOrders(ids, (id) => {
    const session = sessionOf(id);
    return session && projectOf(session)?.machine_id;
  });
  if (!orders) return void setHubError(t.side.changed);
  if (!hub.features.includes("global_pins")) {
    // An older Hub accepts only complete lists from one machine at a time.
    let moved: string | undefined;
    for (const [i, session] of current.entries()) {
      if (session.id === ids[i]) continue;
      const machine = projectOf(session)?.machine_id;
      if (!machine || moved && moved !== machine) return void setHubError(t.side.updatePins);
      moved = machine;
    }
    const order = moved && orders.get(moved);
    if (moved && order) orderGroup("order_pins", moved, order.pin_order);
    return;
  }
  if (!link?.send({ type: "order_all_pins", ids })) return void setHubError(t.link.hubOffline);
  setHub((draft) => {
    for (const machine of draft.machines) {
      const order = orders.get(machine.id);
      if (order) Object.assign(machine, order);
    }
  });
}

export function orderGroup(type: "order_projects" | "order_pins", machine_id: string, ids: string[]): void {
  if (type === "order_pins" && hub.status === "online" && !byId(hub.machines, machine_id)?.pin_order) {
    return void setHubError(t.side.updatePins);
  }
  if (!link?.send({ type, machine_id, ids })) return void setHubError(t.link.hubOffline);
  setHub((draft) => {
    const machine = byId(draft.machines, machine_id);
    if (machine) machine[type === "order_pins" ? "pin_order" : "project_order"] = ids;
  });
}

let link: Link<ClientToHub> | undefined;
const requests = createRequests<HubToClient>();
const [sharingHub, setSharingHub] = createSignal<string>();
export const [gameRevision, updateGames] = createSignal(0);
export function watchGames(active: boolean) {
  link?.send({ type: "watch_games", active });
}
export const gameRequest = (action: GameAction) =>
  request(request_id => ({
    type: "game", request_id, action, pass_play: hub.features.includes("pass_play") || undefined,
  }), "game_state");
const [inboxRevision, updateInbox] = createSignal(0);
export { inboxRevision, sharingHub };
export const listShared = () => request(request_id => ({ type: "list_shared", request_id }), "shared_inbox");
export const postShared = (message: SharedMessage) =>
  request(request_id => ({ type: "post_shared", request_id, message }), "config_saved");
export const uploadShared = (id: string, part: number, data: string) =>
  request(request_id => ({ type: "upload_shared", request_id, id, part, data }), "config_saved");
export const readShared = (id: string, part: number) =>
  request(request_id => ({ type: "read_shared", request_id, id, part }), "shared_part");
export const deleteShared = (id: string) =>
  request(request_id => ({ type: "delete_shared", request_id, id }), "config_saved");

/** Keeps the release a hub named as it refused this device, so an app that
 *  is too old for the hub can offer it. */
export function keepRelease(release: Release | null | undefined): void {
  if (!release) return;
  setHub((draft) => {
    draft.release = release;
  });
}

/** Leaving can be interrupted after the Hub removes the device. Remember
 * the user's decision before sending it, and resume before loading cached chats. */
const [leaving, setLeaving] = createSignal<string>();
export { leaving };
let heldProfile: { mode: LockMode; release: () => Promise<void> } | undefined;
export const canCancelLeave = () => heldProfile?.mode === "exclusive" && leavePending() === "request";
export function cancelLeave() {
  if (!transitioning && currentProfile() && canCancelLeave()) recordLeave(null);
  location.reload();
}
const profile = "weft.active";

const [unreadableWork, setUnreadableWork] = createSignal(false);
export { unreadableWork };

// Web Locks cannot upgrade atomically. Until the previous lock is
// reacquired and its record checked, this window cannot accept edits.
async function profileLock(mode: LockMode) {
  const root = document.getElementById("root")!;
  root.inert = true;
  if (heldProfile?.mode !== mode) {
    const previous = heldProfile;
    heldProfile = undefined;
    await previous?.release();
    const release = await reserve(profile, mode, mode === "shared");
    if (!release) return false;
    heldProfile = { release, mode };
  }
  if (!currentProfile() || (mode === "shared" && leavePending())) {
    disconnect();
    location.reload();
    return false;
  }
  root.inert = false;
  return true;
}

async function exclusive(discard = false) {
  try {
    if (!await profileLock("exclusive")) return t.settings.otherWindows;
    if (discard || leavePending()) return "";
    const { edits, messages } = await pendingWork();
    // A different window may have left records after this one loaded.
    if ((edits && draftsSynced()) || (messages && !outbox.list.length)) setUnreadableWork(true);
    if (edits || !draftsSynced()) return t.settings.waitDraft;
    if (messages || outbox.list.length) return t.settings.pendingMessages;
    return "";
  } catch {
    return t.settings.clearFailed;
  }
}

// Lock upgrades in one window must not overlap. On failure, downgrade
// only the lock acquired here. A committed change holds it through reload.
let transitioning = false;
export async function replaceDevice(discard: boolean, change?: () => Promise<string | void>) {
  if (transitioning) return t.settings.otherWindows;
  transitioning = true;
  try {
    const problem = await exclusive(discard);
    if (problem || !change) return problem;
    return (await change()) ?? "";
  } finally {
    try {
      if (currentProfile() && !leavePending()) await profileLock("shared");
    } finally {
      transitioning = false;
    }
  }
}

export async function unpair(pairing: Pairing) {
  const problem = await replaceDevice(false, async () => {
    if (!await beginLeave()) return t.project.finishFirst;
    setLeaving("");
    disconnect();
    const reply = await control(pairing.relay, pairing.privateKey, { type: "leave", token: pairing.token })
      .catch(() => undefined);
    if (reply?.type === "rejected" && reply.reason === "transfer trust") {
      recordLeave(null);
      setLeaving(t.settings.transferFirst);
      return;
    }
    if (reply?.type !== "left") {
      setLeaving(t.settings.devicesError);
      return;
    }
    await finishLeave();
  });
  if (problem && leavePending()) setLeaving(problem);
  return problem;
}

async function finishLeave() {
  setLeaving("");
  try {
    recordLeave("cleanup");
    await eraseDevice();
    await forgetHub();
  } catch {
    setLeaving(t.settings.cleanupFailed);
  }
}

export function reconnectDomain(origin: string, ready: () => boolean) {
  return replaceDevice(true, async () =>
    await bindDomain(origin, ready).catch(() => false) ? "" : t.pair.domainFailed);
}

// Recover the original signer without revoking the active one. No device
// cache is removed and only one connection is active after the reload.
export function restoreConnection(id: string, discard = false) {
  return replaceDevice(discard, () => recoverDevice(id).catch(() => t.pair.keyLost));
}

async function eraseDevice() {
  disconnect();
  window.clearTimeout(keepTimer);
  keepTimer = undefined;
  clearAttachments();
  closeViews();
  setZoomed(null);
  setPinnedPreview(null);
  clearFiles();
  clearRenderings();
  await clearCache();
  erasePreferences();
}

/** Connects to the hub this device was paired with earlier, if any, and
 *  shows what the device kept of it until the hub has answered. */
export async function resume(): Promise<void> {
  if (!await profileLock(leavePending() ? "exclusive" : "shared")) {
    document.getElementById("root")!.inert = false;
    return void setLeaving(t.settings.otherWindows);
  }
  if (leavePending() === "cleanup") return finishLeave();
  const read = deviceReader();
  if (!leavePending()) {
    const restored = await Promise.allSettled([restoreEdits(read), restoreOutbox(read)]);
    if (restored.some((result) => result.status === "rejected")) {
      setUnreadableWork(true);
      setHubError(t.chat.draftRead);
    }
  }
  let pairing: Pairing | null;
  try {
    pairing = await loadPairing(read);
  } catch {
    setHub((draft) => { draft.status = "rejected"; draft.reason = t.pair.keyLost; });
    return;
  }
  if (!pairing || link) return;
  if (leavePending()) {
    void unpair(pairing);
    return;
  }
  setHub((draft) => { draft.pairing = pairing; });
  connect(pairing, await clientVersion);
  void readDraftMarks<DraftMarks[string]>().then((marks) => {
    if (!link) return;
    cachedMarks = marks;
    restoreDraftMarks(marks);
  });
  void readLists<Lists>().then((lists) => {
    if (!link || !lists || untrack(() => hub.loaded)) return;
    for (const machine of lists.machines) machine.online = false;
    lists.sessions.forEach(observeArchive);
    setHub((draft) => fill(draft, lists));
  });
}

/** What a snapshot of the hub holds. */
type Lists = Pick<HubState, "machines" | "projects" | "presets" | "sessions">;

let cachedMarks: DraftMarks | undefined;
export function followDraftMarks() {
  createEffect(draftMarks, (marks) => {
    if (!cachedMarks) return;
    for (const id of new Set([...Object.keys(cachedMarks), ...Object.keys(marks)])) {
      if (marks[id] !== cachedMarks[id]) void writeDraftMark(id, marks[id]);
    }
    cachedMarks = marks;
  });
}

// Purge ids have already been consumed by the cache cleanup. They can
// number in the thousands and are never needed in the reactive index.
function visibleMachine(machine: Machine): Machine {
  const previous = byId(raw.machines, machine.id);
  // A presence change carries the whole machine. Retain unchanged lists
  // so every connected pane does not need to rebuild its selectors.
  const stable = <T extends string | number>(next: T[], old?: T[]) =>
    old && old.length === next.length && old.every((value, i) => value === next[i]) ? snapshot(old) : next;
  return {
    ...machine,
    clis: stable(machine.clis, previous?.clis),
    project_order: stable(machine.project_order, previous?.project_order),
    pin_order: machine.pin_order && stable(machine.pin_order, previous?.pin_order),
    pin_ranks: machine.pin_ranks && stable(machine.pin_ranks, previous?.pin_ranks),
    purged: [],
  };
}

function fill(draft: HubState, lists: Lists): void {
  reconcile(lists.machines.map(visibleMachine), "id")(draft.machines);
  reconcile(lists.projects, "id")(draft.projects);
  reconcile(lists.presets, "id")(draft.presets);
  reconcile(lists.sessions, "id")(draft.sessions);
  draft.membership++;
  draft.orderRevision = {};
  draft.readRevision = {};
  draft.loaded = true;
}

// A steady stream of changes must not postpone the offline index forever.
let keepTimer: number | undefined;
onClearDownloads(() => {
  window.clearTimeout(keepTimer);
  keepTimer = undefined;
});
function keepSoon(): void {
  keepTimer ??= window.setTimeout(keepLists, 1000);
}

function keepLists() {
  if (keepTimer === undefined) return;
  window.clearTimeout(keepTimer);
  keepTimer = undefined;
  const { machines, projects, presets, sessions } = snapshot(raw);
  void writeLists({ machines, projects, presets, sessions } satisfies Lists);
}

window.addEventListener("pagehide", keepLists);
document.addEventListener("visibilitychange", () => { if (document.hidden) keepLists(); });

export async function saveProject(project: ProjectInput): Promise<void> {
  const saved = await request((request_id) => ({ type: "save_project", project, request_id }), "config_saved");
  if (saved.error) throw new Error(t.project.unavailable);
}

export function executing(s: Session): boolean {
  return !!s.background || s.state === "running" || s.state === "needs_input";
}

type Reuse = string | { branch: string; stamp: string } | null;

function worktreeSource(reuse: Reuse) {
  return typeof reuse === "string" ? currentRevision(reuse) : reuse;
}

export function createSession(
  presetId: string, projectId: string, worktree: string | null = null, model: string | null = null,
  reuse: Reuse = null, effort?: Preset["last_effort"], provider_id?: string,
): Promise<string> {
  return sessionFrom((request_id) => ({
    type: "create_session", request_id, preset_id: presetId, project_id: projectId,
    worktree: worktree?.trim() || null, model, effort, provider_id, reuse: worktreeSource(reuse),
  }));
}

export function continueSession(
  session: Session, preset: string, model: string | null, project: string, branch: string | null, reuse: Reuse,
  effort?: Preset["last_effort"], provider_id?: string,
) {
  return sessionFrom((request_id) => ({
    type: "continue_session", request_id, ...threadRevision(session), project_id: project,
    preset_id: preset, provider_id, model, effort, worktree: branch, reuse: worktreeSource(reuse),
  }));
}

/** Forks a session: a new one of the same preset that begins with a copy of
 *  the conversation as it stands. Resolves with the id of the fork; rejects
 *  with the reason there is none. */
export function forkSession(source: ThreadRevision, through: [number, number]): Promise<string> {
  const current = currentRevision(source.id);
  if (current.run_id !== source.run_id || current.archive_seen !== source.archive_seen) throw new Error(t.side.changed);
  return sessionFrom((request_id) => ({ type: "fork_session", request_id, ...source, through }));
}

/** Opens a conversation the preset's CLI keeps by itself as a session of the
 *  preset, which begins with a copy of it. Resolves with the id of the
 *  session; rejects with the reason there is none. */
export function importSession(project_id: string, cli_session: string, choice: ThreadSelection) {
  return sessionFrom((request_id) => ({
    type: "import_session", request_id, project_id, cli_session, ...choice, effort: choice.effort ?? undefined,
  }));
}

// The sidebar groups thousands of rows. Invalidate a project's derived
// lists on the few changes that affect grouping, ordering or unread marks.
// Individual rows still subscribe to the live session.
function changed(draft: HubState, old: Session, next: Session) {
  const id = old.project_id;
  if (next.preset_id !== old.preset_id || next.project_id !== id ||
      next.pinned !== old.pinned || next.archived !== old.archived ||
      next.worktree !== old.worktree || next.cwd !== old.cwd || next.needs_access !== old.needs_access) draft.membership++;
  if (next.updated_at !== old.updated_at || next.forked_from !== old.forked_from) {
    draft.orderRevision[id] = (draft.orderRevision[id] ?? 0) + 1;
  }
  if (next.unread !== old.unread || next.unread_mark !== old.unread_mark) {
    draft.readRevision[id] = (draft.readRevision[id] ?? 0) + 1;
  }
}

/** Changes a session here at once, where the hub is told: what the hub
 *  says of the session afterwards is what counts, and it says the same
 *  unless it never heard. */
function change(id: string, fields: Partial<Session>, message: (thread: ThreadRevision) => ClientToHub): boolean {
  const current = sessionOf(id);
  if (!current || !link?.send(message(threadRevision(current)))) return false;
  if (fields.effort !== undefined) selectEffort(id, fields.effort);
  setHub((draft) => {
    const session = byId(draft.sessions, id);
    if (!session) return;
    if (fields.pinned !== undefined && fields.pinned !== session.pinned) {
      const machine = byId(draft.machines, byId(draft.presets, session.preset_id)?.machine_id);
      if (machine?.pin_order) {
        const order = updatePins(machine, id, fields.pinned, draft.machines);
        machine.pin_order = order.pin_order;
        if (draft.features.includes("global_pins")) machine.pin_ranks = order.pin_ranks;
      }
    }
    changed(draft, session, { ...session, ...fields });
    Object.assign(session, fields);
  });
  return true;
}

export function renameSession(id: string, title: string): void {
  change(id, { title, named: true }, (thread) => ({ type: "rename_session", ...thread, title }));
}

export function renameMachine(id: string, name: string): void {
  link?.send({ type: "rename_machine", id, name });
}

export function tuneSession(id: string, effort: Session["effort"]): string | undefined {
  const session = sessionOf(id);
  if (!session || session.archived) return t.side.changed;
  if (hub.status !== "online") return t.link.hubOffline;
  if (byId(hub.presets, session.preset_id)?.cli === "agy" && !hub.features.includes("agy_effort")) {
    return t.chat.updateEffort;
  }
  if (!change(id, { effort }, (thread) => ({ type: "tune_session", ...thread, effort }))) return t.link.hubOffline;
}

export async function setContextLimit(thread: Session, limit: number | null) {
  if (thread.archived || sessionOf(thread.id)?.archived) throw new Error(t.side.changed);
  const { error } = await request((request_id) => ({
    type: "set_context_limit", request_id, ...threadRevision(thread), previous: thread.context_limit ?? null, limit,
  }), "config_saved");
  if (error) throw new Error(error === "busy" ? t.side.busy : t.side.changed);
}

export function pinSession(id: string, pinned: boolean): boolean {
  const session = sessionOf(id);
  if (!session || session.archived || pinned === session.pinned) return false;
  if (change(id, { pinned }, (thread) => ({ type: "pin_session", ...thread, pinned }))) return true;
  setHubError(t.link.hubOffline);
  return false;
}

// A restore may enable sending again. Wait for the committed change to the
// exact revision, including when another device is using the same thread.
const [changing, setChanging] = createStore<Record<string, boolean>>({});
export const archiving = (id: string) => !!changing[id];
export async function archiveSession(session: Session) {
  const { id, archived: restore } = session;
  const thread = threadRevision(session);
  if (archiving(id)) return;
  if (executing(session)) return void setHubError(t.side.busy);
  setChanging((draft) => { draft[id] = true; });
  try {
    await editIndex((request_id) => ({ type: "archive_session", request_id, ...thread, restore }));
  } finally {
    setChanging((draft) => { delete draft[id]; });
  }
}

export function markRead(id: string, notice: string | null): void {
  const session = sessionOf(id);
  if (!session?.unread || (session.notice ?? null) !== notice) return;
  change(id, { unread: false }, (thread) => ({ type: "mark_read", ...thread, notice }));
}

export const hasUnread = (session: Session) => session.unread || !!session.unread_mark;

function toggleMark(session: Session) {
  return link?.send({ type: "toggle_unread_mark", ...threadRevision(session), previous: session.unread_mark ?? null });
}

// Only deliberate navigation consumes a manual reminder. A visible pane on
// this or another client can keep acknowledging real replies independently.
export function visitThread(id: string | null) {
  untrack(() => {
    const session = sessionOf(id);
    if (session?.unread_mark && !session.archived && hub.features.includes("unread_marks")) toggleMark(session);
  });
}

export function toggleUnread(session: Session) {
  if (session.archived) return;
  if (hub.status !== "online") return void setHubError(t.link.hubOffline);
  if (session.unread_mark || !session.unread) {
    if (!hub.features.includes("unread_marks")) return void setHubError(t.side.updateUnread);
    if (!toggleMark(session)) return void setHubError(t.link.hubOffline);
  }
  if (session.unread) markRead(session.id, session.notice ?? null);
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

const projectIndex = createMemo(() => new Map(raw.projects.map((project) => [project.id, project])));

export function projectOf(session: Session): Project | undefined {
  return projectIndex().get(session.project_id);
}

export function machineOf(preset: Preset | undefined): Machine | undefined {
  return byId(hub.machines, preset?.machine_id);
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
  for (const { id, endpoint, online } of machines) {
    const secret = endpoint && machineSecret(privateKey, endpoint);
    const old = targets.get(id);
    if (old && old.online === online && endpoint && old.meeting.room === endpoint.room && old.meeting.secret === secret) continue;
    remove(id);
    if (!endpoint || !secret) continue;
    const target: Target = {
      machineId: id, online,
      linkThreads,
      meeting: { url: raw.pairing!.relay, room: endpoint.room, node: id, secret, relayKey: relayKey(privateKey) },
      valid: () => targets.get(id) === target,
    };
    targets.set(id, target);
    if (online) resumeTerminals(target);
    changed = true;
  }
  if (changed) refreshTargets((v) => v + 1);
}

/** Where a machine listens, once this device is paired. */
export function targetOfMachine(machineId: string): Target | undefined {
  targetVersion();
  return targets.get(machineId);
}

/** Where a session's content lives, once the hub's state is known. */
export function targetOf(sessionId: string): Target | undefined {
  const session = sessionOf(sessionId);
  const machine = machineOf(byId(hub.presets, session?.preset_id));
  return machine && targetOfMachine(machine.id);
}

function connect(pairing: Pairing, version: string): void {
  link = createLink<HubToClient, ClientToHub>({
    hub: { url: pairing.relay, privateKey: pairing.privateKey, token: pairing.token, version, membership: pairing.membership },
    onMessage: receive,
    onStatus: (status, note) => {
      setSharingHub(note.sharing ? note.membership?.hub_id : undefined);
      if (status === "online") {
        reportPresence();
        void finishReplacement(note.membership!, (id) => deleteCache("weft." + id))
          .catch(() => setHubError(t.settings.cleanupFailed));
      } else {
        setApprovals(undefined);
        requests.abandon();
        authorize([], true);
      }
      setHub((draft) => {
        draft.status = status;
        draft.reason = note.reason ?? "";
        if (status === "online") draft.version = note.version ?? "";
        else {
          draft.features = [];
          draft.delay = null;
          draft.clients = {};
          for (const machine of draft.machines) machine.online = false;
        }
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
  setSharingHub(undefined);
  window.clearTimeout(titleTimer);
  titleTimer = undefined;
  titleMachines.clear();
  pendingTitles.clear();
  authorize([], true);
  link?.close();
  link = undefined;
  requests.abandon();
  cachedMarks = undefined;
  closeAll();
}

/** Asks the hub and resolves with its reply, which is of type `expect`.
 *  Rejects when the hub cannot be reached. */
async function request<K extends HubToClient["type"]>(
  make: (requestId: string) => ClientToHub,
  expect: K,
): Promise<Extract<HubToClient, { type: K }>> {
  const reply = await requests.ask((id) => link?.send(make(id)) ?? false, expect === "session_created" ? 910_000 : 90_000);
  if (reply.type !== expect) throw new Error("unexpected reply");
  return reply as Extract<HubToClient, { type: K }>;
}

export function emptyMachines() {
  const occupied = new Set([...raw.presets.filter((p) => p.env_id), ...raw.projects].map((one) => one.machine_id));
  return raw.machines.filter((m) => m.online && !!m.endpoint && !occupied.has(m.id));
}

export function transferPresets(machineId: string) {
  return raw.presets.filter((b) => b.machine_id === machineId).map((b) => ({
    id: b.id, cli: b.cli, env_id: b.env_id ?? null,
  }));
}

export function portableSpaces() {
  const { machines, presets, projects, sessions } = snapshot(raw);
  return machines.map((machine) => {
    const machine_id = machine.id;
    const agents = presets.filter((preset) => preset.machine_id === machine_id);
    const ids = new Set(agents.map((b) => b.id));
    const owned = projects.filter((p) => p.machine_id === machine_id);
    const threads = sessions.filter((s) => ids.has(s.preset_id));
    const pins = threads.filter((s) => s.pinned && !s.archived);
    const space: SpaceIndex = {
      machine_id, order: machine.project_order,
      pin_order: orderedPins(pins, owned, [machine]).map((s) => s.id),
      // Keep transient catalog fields out of the portable project format.
      projects: owned.map(({ id, name, cwd, created_at }) =>
        ({ id, name, machine_id, cwd, created_at })),
      presets: agents,
      sessions: threads.map(({ notice_seq: _, question_seq: _question, ...s }) => ({ ...s, title: s.named ? s.title : "" })),
    };
    return { name: machine.name, space };
  });
}

export function projectAt(machine: string, cwd: string) {
  return raw.projects.find((p) => p.machine_id === machine && p.cwd === cwd);
}

// Reserve the envelope, request ID and an optional replaced machine ID.
export function checkIndexSize(space: SpaceIndex) {
  if (new Blob([JSON.stringify(space)]).size > (4 << 20) - 512) throw new Error(t.backup.largeIndex);
}

export async function importProject(space: SpaceIndex, source: string, receipt: string | null = null) {
  checkIndexSize(space);
  const project = space.projects[0];
  const existing = projectAt(space.machine_id, project.cwd);
  if (space.thread_only) {
    if (existing?.id !== project.id) throw new Error(t.project.targetChanged);
    if (sessionOf(space.sessions[0].id)?.project_id === project.id) return;
  } else {
    if (existing?.id === project.id) return;
    if (existing) throw new Error(t.project.duplicate);
  }
  for (const id of receipt ? [space.machine_id] : [source, space.machine_id]) {
    const machine = byId(hub.machines, id);
    if (!machine?.endpoint || !machine.online) throw new Error(t.link.machineOffline);
    if (!receipt && machine.endpoint.isolated) throw new Error(t.project.isolated);
  }
  const reply = await request((request_id) => ({ type: "import_project", request_id, source, space, receipt }), "space_restored");
  if (reply.error) throw new Error(reply.error);
}

export async function restoreSpace(space: SpaceIndex, receipt: string | null, replaces?: string, index_only = false) {
  checkIndexSize(space);
  const result = await request((request_id) => ({ type: "restore_space", request_id, space, replaces, receipt, index_only }), "space_restored");
  if (result.error) throw new Error(result.error);
}

/** The id of the session a request made; rejects with the reason there is none. */
async function sessionFrom(make: (requestId: string) => ClientToHub): Promise<string> {
  const reply = await request(make, "session_created");
  if (reply.error === "machine updating") throw new Error(t.link.machineUpdating);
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

/** Lock screens show only the state unless this device opts in to previews. */
async function announce(message: Extract<HubToClient, { type: "notify" }>): Promise<void> {
  const id = message.session_id;
  const target = targetOf(id);
  const previews = noticePreviews();
  const ticket = sessionOf(id)?.notice;
  const sequence = sessionOf(id)?.question_seq;
  const question = sequence !== undefined;
  const current = () => {
    const session = sessionOf(id);
    return hub.status === "online" && !!target && targetOf(id) === target &&
      !!session?.unread && !session.archived && session.notice === ticket && noticePreviews() === previews &&
      (question ? session.question_seq === sequence : session.state === message.state);
  };
  if (!target || !current()) return;
  const state = question && message.state === "running" ? t.settings.noticeQuestion :
    t.settings.noticeState[question ? "needs_input" : message.state];
  if (!previews) return notify({ tag: id, title: "Weft", body: state }, current);
  const said = await Promise.race([
    ask(target, { kind: "excerpt", session_id: id, needs_input: question }, "excerpt")
      .then((reply) => reply.text),
    new Promise<string>((resolve) => window.setTimeout(() => resolve(""), EXCERPT_WAIT)),
  ]).catch(() => "");
  if (!current()) return;
  void notify({ tag: id, title: sessionOf(id)?.title || message.title, body: said || state }, current);
}

function discard(id: string): void {
  forget(id);
  dismiss(id);
  closePane(id);
  closeSessionViews(id);
  clearFiles(id);
}

// Reuse the same tunnels as titles. Limit both the catalog budget and
// the number of connections that speculative work can initiate.
function firstScreen(sessions: Session[], owners: Map<string, string>) {
  if (document.hidden) return;
  const groups = new Map<Target, { thread: ThreadRevision; stamp: string }[]>();
  const newest = sessions.filter((s) => !s.archived && !s.needs_access)
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updated_at - a.updated_at);
  let remaining = 64;
  for (const session of newest) {
    const target = targets.get(owners.get(session.preset_id) ?? "");
    if (!target?.online) continue;
    if (!groups.has(target)) {
      if (groups.size >= 8) continue;
      groups.set(target, []);
    }
    const stamp = JSON.stringify([session.updated_at, session.notice_seq, session.state]);
    groups.get(target)!.push({ thread: threadRevision(session), stamp });
    if (!--remaining) break;
  }
  for (const [target, group] of groups) void previewRecent(target, group, raw.loaded);
}

// A generated title often quotes the first prompt. Fetch it from the
// owning daemon after the index renders, newest first, in bounded batches.
const pendingTitles = new Set<string>();
let titleTimer: number | undefined;
const titleMachines = new Set<string>();
function scheduleTitles() {
  if (titleTimer !== undefined) return;
  titleTimer = window.setTimeout(() => {
    titleTimer = undefined;
    const owners = new Map(raw.presets.map((b) => [b.id, b.machine_id]));
    const work = new Map<string, Session[]>();
    for (const session of hub.sessions) {
      if (session.named) continue;
      const owner = owners.get(session.preset_id);
      if (!owner || (!titleMachines.has(owner) && !pendingTitles.has(session.id))) continue;
      if (!work.has(owner)) work.set(owner, []);
      work.get(owner)!.push(session);
    }
    titleMachines.clear();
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
    if (!found || link !== origin || targetOfMachine(machine) !== target) return;
    const updates = ids.flatMap((id) => {
      const row = roster().get(id);
      const title = found.titles[id];
      return row && title && !row.session.named && row.session.title !== title ? [{ id, index: row.index, title }] : [];
    });
    if (!updates.length) continue;
    setHub((draft) => {
      for (const { id, index, title } of updates) {
        const session = draft.sessions[index];
        if (session?.id === id && !session.named) session.title = title;
      }
    });
    keepSoon();
  }
}

function receive(message: HubToClient): void {
  if (message.type === "game_changed") return void updateGames(n => n + 1);
  if (message.type === "shared_changed") return void updateInbox(n => n + 1);
  if (message.type === "connected_clients") {
    setHub((draft) => { reconcile(message.versions)(draft.clients); });
    return;
  }
  if (message.type === "device_approvals") {
    const previous = approvals()?.pending ?? [];
    for (const request of message.pending) {
      if (!previous.some((one) => one.challenge === request.challenge) && document.hidden) {
        void notify({
          tag: request.challenge, title: "Weft", body: request.transfer ? t.pair.transferIncoming : t.pair.request,
        }, () => !!approvals()?.pending.some((item) => item.challenge === request.challenge));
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
  if (message.type === "error") return void setHubError(message.text === "stop running sessions" ? t.side.busy : message.text);
  if (message.type === "snapshot" || message.type === "machine_changed") {
    const machines = message.type === "snapshot" ? message.machines : [message.machine];
    authorize(machines, message.type === "snapshot");
  }
  if (message.type === "snapshot") {
    const owners = new Map(message.presets.map((preset) => [preset.id, preset.machine_id]));
    message.sessions.forEach(observeArchive);
    firstScreen(message.sessions, owners);
    resumePending(message.sessions,
      (id) => targets.get(owners.get(id) ?? ""));
    for (const session of message.sessions) {
      const cached = roster().get(session.id)?.session;
      if (!session.named) session.title = cached && !cached.named ? cached.title : "";
    }
    for (const machine of message.machines) if (machine.online) titleMachines.add(machine.id);
    scheduleTitles();
  } else if (message.type === "session_changed" && !message.session.named) {
    const old = roster().get(message.session.id)?.session;
    message.session.title = old && !old.named ? old.title : "";
    if (!old || old.state !== message.session.state || old.preset_id !== message.session.preset_id) {
      pendingTitles.add(message.session.id);
      scheduleTitles();
    }
  }
  if (message.type === "snapshot") {
    preloadRecent((id, purpose) => {
      if (purpose === "view") return targetOf(id);
      const session = sessionOf(id);
      if (!session || session.needs_access || purpose === "prefetch" && session.archived) return;
      const target = targetOf(id);
      return target?.online ? target : undefined;
    });
  } else if (message.type === "session_changed") {
    observeArchive(message.session);
    if (message.session.archived) dismiss(message.session.id);
    const old = roster().get(message.session.id)?.session;
    const { id, notice, unread, archived } = message.session;
    if (unread && notice && !archived && notice !== old?.notice) reportNotice({ id, ticket: notice });
    if (old && old.preset_id !== message.session.preset_id &&
        byId(raw.presets, old.preset_id)?.machine_id !== byId(raw.presets, message.session.preset_id)?.machine_id) {
      suspendSession(old.id);
    }
  }
  if (message.type === "machine_changed" || message.type === "session_changed" && !message.session.needs_access) {
    const current = link;
    const machine = message.type === "machine_changed" ? message.machine : undefined;
    const old = message.type === "session_changed" && roster().get(message.session.id)?.session;
    const granted = message.type === "session_changed" && old && (old.needs_access || old.archived) && !message.session.archived;
    const online = machine?.online && !byId(raw.machines, machine.id)?.online;
    if (machine && online) {
      titleMachines.add(machine.id);
      scheduleTitles();
    }
    if (online || granted) window.setTimeout(() => {
      if (current && current === link) {
        resumePending(hub.sessions, (id) => {
          const preset = byId(hub.presets, id);
          return preset && targetOfMachine(preset.machine_id);
        });
      }
    }, 0);
  }
  if (message.type !== "release") keepSoon();
  if (message.type === "session_deleted") {
    const purged = new Set([message.id]);
    void catalogCache(purged);
    discard(message.id);
  }
  if (message.type === "snapshot") {
    const purged = new Set(message.machines.flatMap((machine) => machine.purged ?? []));
    for (const session of message.sessions) purged.delete(session.id);
    void catalogCache(purged, new Set(message.sessions.map((session) => session.id)));
    const previous = new Set(raw.sessions.map((session) => session.id));
    for (const entry of outbox.list) previous.add(entry.sessionId);
    for (const id of previous) if (purged.has(id)) discard(id);
  } else if (message.type === "session_changed" && !roster().has(message.session.id)) {
    void catalogCache(new Set(), new Set([message.session.id]));
  }
  // A session read on any device needs no notification on this one.
  if (message.type === "session_changed" && !message.session.unread) dismiss(message.session.id);
  setHub((draft) => {
    switch (message.type) {
      case "snapshot": {
        draft.features = message.features ?? [];
        // A rolled-back Hub can echo orders it can no longer edit. Filter live
        // records here so the offline cache keeps the last usable ordering.
        if (!draft.features.includes("global_pins")) for (const m of message.machines) delete m.pin_ranks;
        fill(draft, message);
        break;
      }
      case "machine_changed":
        if (!draft.features.includes("global_pins")) delete message.machine.pin_ranks;
        upsertById(draft.machines, visibleMachine(message.machine));
        break;
      case "machines_ordered":
        applyMachineOrder(draft.machines, message.ids);
        break;
      case "project_changed":
        upsertById(draft.projects, message.project);
        break;
      case "project_deleted":
        delete draft.orderRevision[message.id];
        delete draft.readRevision[message.id];
        removeById(draft.projects, message.id);
        break;
      case "preset_changed":
        upsertById(draft.presets, message.preset);
        break;
      case "preset_deleted":
        removeById(draft.presets, message.id);
        break;
      case "session_changed": {
        const next = message.session;
        const old = byId(draft.sessions, next.id);
        if (old) {
          changed(draft, old, next);
          reconcile(next, "id")(old);
        } else {
          draft.membership++;
          draft.sessions.push(next);
        }
        break;
      }
      case "session_deleted":
        removeById(draft.sessions, message.id);
        draft.membership++;
        break;
      case "release":
        draft.release = { version: message.version, page: message.page, apk: message.apk };
        break;
    }
  });
}
