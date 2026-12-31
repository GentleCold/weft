import { closeThreadPanel, forgetPanel, hasPanelDraft } from "./thread";
// What is on screen: the sessions side by side, the part a narrow window
// shows, what the viewer has open, and the open dialog.

import { createMemo, createSignal, untrack } from "solid-js";

import {
  adjust, arrangement, divide, frame, MAX_PANES, minimum, PANE_HEIGHT, PANE_MIN, sameShape, SEAM, validTree, without,
  type Arrangement, type Axis, type Tree,
} from "../lib/panes";
import { t } from "../strings";
import type { SymbolPosition } from "../lib/symbols";
import type {
  Cli, CliLogin, ContextUsage, ExtensionKind, FileDiff, Preset, Project, Reply, ReviewRange, Session, ThreadSelection, Usage,
} from "../proto";
import { hasUnfinishedAnswers } from "./answers";
import { projectOf, sessionFile, visitThread } from "./hub";
import { profileKey } from "./pairing";
import { present } from "./presence";

// The machine being browsed can differ from the focused thread's machine.
export const [browsingMachine, browseMachine] = createSignal<string>();

/** A narrow window shows one part at a time. */
type Pane = "list" | "chat" | "panel";
const [destination, setDestination] = createSignal<Pane>("list");
// Clicking prose or a gutter can leave the keyboard on <body>. Keep the
// last interaction as well as explicit navigation (including tab changes).
let area: Pane | "viewer" = "chat";
export const findArea = () => area;
export function setPane(next: Pane) {
  area = next;
  setDestination(next);
}
export const pane = () => destination() === "panel" && !hasPanel() ? (selected() ? "chat" : "list") : destination();

const narrowWindow = window.matchMedia("(max-width: 760px), (pointer: coarse) and (max-height: 540px)");
const [narrowNow, setNarrow] = createSignal(narrowWindow.matches);
/** Phone navigation also applies to a wide touch screen short on reading space. */
export const narrow = narrowNow;
narrowWindow.addEventListener("change", () => setNarrow(narrowWindow.matches));

const [width, setWidth] = createSignal(window.innerWidth);
const [height, setHeight] = createSignal(window.innerHeight);
const [visibleHeight, setHeightLimit] = createSignal<number>();
const [typing, setTyping] = createSignal(false);
export { visibleHeight, typing };
export function setViewport(pixels: number, writing: boolean) {
  setHeightLimit(pixels);
  setTyping(writing);
}

// Fit the grid inside the safe area, including landscape camera cutouts.
export function measureWorkplace(root: HTMLElement) {
  const observer = new ResizeObserver(([entry]) => {
    setWidth(entry.contentRect.width);
    setHeight(entry.contentRect.height);
  });
  observer.observe(root);
  return () => observer.disconnect();
}

function preference(key: string) {
  const [value, setValue] = createSignal(localStorage.getItem(key) === "true");
  return [value, (next: boolean) => {
    setValue(next);
    localStorage.setItem(key, String(next));
  }] as const;
}

const [bottom, setBottom] = preference(profileKey("weft.bottom"));

interface Layout {
  tree: Tree;
  panes: (string | null)[];
  focus: number;
}

const PANES_KEY = profileKey("weft.panes");

function keptLayout(): Layout {
  try {
    const kept = JSON.parse(localStorage.getItem(PANES_KEY) ?? "") as Layout & { mode?: Axis; widths?: number[] };
    const mode = kept.mode === "rows" ? "rows" : "columns";
    const panes = [...new Set(kept.panes)].filter((id) => id === null || typeof id === "string").slice(0, MAX_PANES);
    const focus = Math.min(Math.max(0, Math.trunc(kept.focus) || 0), panes.length - 1);
    if (panes.length) {
      const sizes = kept.widths;
      const sized = Array.isArray(sizes) && sizes.length === panes.length &&
        sizes.every((n) => Number.isFinite(n) && n > 0);
      const tree = validTree(kept.tree, panes.length) ? kept.tree :
        arrangement(mode, panes.length, sized ? sizes : undefined);
      return { tree, panes, focus };
    }
  } catch {
    // Nothing kept, or not in this form.
  }
  return { tree: null, panes: [null], focus: 0 };
}

/** The layout as it is; the signal follows it. */
let arranged = keptLayout();
const [layout, setLayout] = createSignal(arranged);

/** `keep` is false while a width is being dragged: only where it ends is kept. */
function arrange(next: Layout, keep = true): void {
  if (arranged.panes[arranged.focus] !== next.panes[next.focus]) paneVisit++;
  arranged = next;
  setLayout(next);
  if (keep) localStorage.setItem(PANES_KEY, JSON.stringify(next));
}

let paneVisit = 0;
/** Navigation completing later can only replace the pane that requested it. */
export function fromWorkplace() {
  const origin = paneVisit, file = current, tab = panel(), screen = pane();
  return () => paneVisit === origin && current === file && panel() === tab && pane() === screen;
}

export function fromPane() {
  const origin = paneVisit;
  return () => paneVisit === origin;
}

/** The session of the pane the user is in. */
export const selected = (): string | null => layout().panes[layout().focus] ?? null;

/** How many panes there are, on screen or not. */
export const paneCount = (): number => layout().panes.length;
export const allPanes = () => layout().panes;
const [solo, setSolo] = createSignal(false);
export const singlePane = () => solo() && paneCount() > 1;
export function toggleSolo() {
  if (arranged.panes.length > 1) setSolo(!solo());
}
export const arrangedAs = (mode: Arrangement) => sameShape(layout().tree, arrangement(mode, paneCount()));
export const paneTree = () => layout().tree;
const [expanded, setExpanded] = createSignal(false);
export const focusedViewer = () => expanded() && !!viewing() && !narrow();
export function expandViewer(value: boolean) {
  setExpanded(value);
}

const PANEL_MIN = 296;
const DOCK_MIN = 446;
const DOCK_HEIGHT = 238;
const RAIL = 52;
const PAIR_WIDTH = 2 * (PANE_MIN + SEAM);
const usableHeight = () => Math.min(height(), visibleHeight() ?? Infinity);
const areaHeight = () => usableHeight() - (typing() ? 0 : 48);
const hasPanel = () => !!panel() && !!selected();

// A file needs more room than a transcript. Fold the session list first,
// and remember a deliberate override until the reader returns to chat.
const [collapsed, collapse] = preference(profileKey("weft.sidebar"));
const [revealList, reveal] = createSignal(false);
const LIST_KEY = profileKey("weft.listWidth");
const [sidebarWidth, setSidebarWidth] = createSignal(Number(localStorage.getItem(LIST_KEY)) || 288);
const clampWidth = (value: number) => Math.max(246, Math.min(value, 480, width() - PANE_MIN));
function preferRail(reader: boolean) {
  const available = width() - clampWidth(sidebarWidth()) - (hasPanel() ? PANEL_MIN : 0);
  if (reader) return available < 1090;
  return !singlePane() && paneCount() > 1 && available < minimum(layout().tree).w;
}
function compact(reader: boolean) {
  return collapsed() || (reader && expanded()) || (!revealList() && preferRail(reader));
}
export const sidebarHidden = () => !narrow() && compact(!!viewing());
const reduced = () => width() >= 980 ? RAIL : 0;
export const rail = () => sidebarHidden() && reduced() > 0;
/** Content box available to a focused reader, after the rail, frame and tab strip. */
export function readerSpace(withPanel = false) {
  if (narrow()) return { width: width(), height: height() - 52 };
  const frame = SEAM + 2;
  return {
    width: width() - reduced() - frame - (withPanel ? sideWidths().panel : 0),
    height: areaHeight() - frame - 50,
  };
}
export const directoryWidth = () => clampWidth(sidebarWidth());
export const listWidth = () => sidebarHidden() ? reduced() : directoryWidth();
export const toggleSidebar = () => {
  const show = sidebarHidden();
  if (focusedViewer()) expandViewer(false);
  const temporary = preferRail(!!viewing());
  reveal(show && temporary);
  if (show || !temporary) collapse(!show);
};

export function sizeSidebar(pixels: number, keep: boolean) {
  const size = clampWidth(pixels || 288);
  setSidebarWidth(size);
  if (keep) localStorage.setItem(LIST_KEY, String(size));
}
const [panelWidth, setPanelWidth] = createSignal(Number(localStorage.getItem(profileKey("weft.panelWidth"))) || 0);
export function sizePanel(pixels: number, keep: boolean) {
  const size = pixels ? Math.max(PANEL_MIN, Math.min(pixels, width() - listWidth() - PANE_MIN)) : 0;
  setPanelWidth(size);
  if (keep) localStorage.setItem(profileKey("weft.panelWidth"), String(size));
}
function overlay(reader: boolean) {
  const rest = width() - (compact(reader) ? reduced() : clampWidth(sidebarWidth()));
  if (reader && expanded()) return rest < PANEL_MIN + DOCK_MIN;
  return rest < PANEL_MIN + (reader && !fitsBelow() ? PANE_MIN + DOCK_MIN : PANE_MIN);
}
export const panelOver = () => !narrow() && hasPanel() && overlay(!!viewing());
const fitsRight = (withPanel: boolean) =>
  width() - listWidth() - (withPanel && !panelOver() ? PANEL_MIN : 0) >= PANE_MIN + DOCK_MIN;
const fitsBelow = () => areaHeight() >= PANE_HEIGHT + DOCK_HEIGHT;
const below = (withPanel: boolean) => !narrow() && !focusedViewer() && fitsBelow() && (bottom() || !fitsRight(withPanel));
export const dockBelow = () => below(hasPanel());
export const canMoveDock = () => !narrow() && !focusedViewer() && fitsBelow() && fitsRight(hasPanel());
export const moveDock = () => setBottom(!dockBelow());

function beside(withPanel: boolean) {
  const rest = width() - listWidth();
  const wanted = withPanel && !panelOver()
    ? Math.min(Math.max(PANEL_MIN, panelWidth() || Math.min(354, 0.205 * width())), rest - (focusedViewer() ? DOCK_MIN : PANE_MIN))
    : 0;
  const visible = !!viewing() && !narrow() && !focusedViewer();
  const across = visible && !below(withPanel) && fitsRight(withPanel);
  const panel = across ? Math.min(wanted, rest - PANE_MIN - DOCK_MIN) : wanted;
  const dock = across ? Math.max(DOCK_MIN, Math.min(dockShare() * (rest - panel), rest - panel - PANE_MIN)) : 0;
  const lower = visible && below(withPanel)
    ? Math.max(DOCK_HEIGHT, Math.min(lowerShare() * areaHeight(), areaHeight() - PANE_HEIGHT)) : 0;
  return { panel, dock, lower };
}

function space(withPanel: boolean) {
  const taken = beside(withPanel);
  return { w: width() - listWidth() - taken.panel - taken.dock, h: areaHeight() - taken.lower };
}

export const canArrange = (axis: Axis) => axis === "rows"
  ? areaHeight() >= 2 * (PANE_HEIGHT + SEAM) : width() - reduced() >= PAIR_WIDTH;
export const canAddPane = () => !narrow() && !allPanes().includes(null) && paneCount() < MAX_PANES &&
  (canArrange("columns") || canArrange("rows"));

/** Shows a session: in the pane it already has, or else in the one the user is in. */
export function select(sessionId: string): void {
  visitThread(sessionId);
  displayThread(sessionId);
}

function displayThread(sessionId: string): void {
  revealPane();
  const { panes, focus } = arranged;
  const at = panes.indexOf(sessionId);
  const taken = panes.map((had, index) => (index === focus ? sessionId : had));
  arrange(at >= 0 ? { ...arranged, focus: at } : { ...arranged, panes: taken });
  setPane("chat");
}

// An explicit split can reclaim space from the viewer. Its tabs remain
// open and the reader can restore them from the shared bar.
function uncover(tree: Tree) {
  setSolo(false);
  const need = minimum(tree);
  const fits = (withPanel: boolean) => {
    const { w, h } = space(withPanel);
    return w >= need.w && h >= need.h;
  };
  if (viewing() && (!docked() || !fits(false))) hideViewer();
  if (panel() && (panelOver() || !fits(true))) showPanel(null);
  reveal(false);
  setPane("chat");
}

export function arrangePanes(mode: Arrangement) {
  const tree = arrangement(mode, arranged.panes.length);
  arrange({ ...arranged, tree });
  uncover(tree);
}

/** Only the source slot splits. Keep one empty slot and one view per thread. */
export function split(beside: string | null, sessionId: string | null = null, axis: Axis = "columns"): void {
  const { panes } = arranged;
  if (panes.includes(sessionId)) return showPane(sessionId);
  if (!canAddPane()) {
    if (sessionId) {
      if (panes.includes(null)) focusPane(null);
      select(sessionId);
    }
    return;
  }
  const at = panes.indexOf(beside) + 1 || panes.length;
  visitThread(sessionId);
  if (!canArrange(axis)) axis = axis === "columns" ? "rows" : "columns";
  const tree = divide(arranged.tree, at - 1, axis);
  arrange({ tree, panes: [...panes.slice(0, at), sessionId, ...panes.slice(at)], focus: at });
  uncover(tree);
}

/** Shuts the pane that shows `sessionId`. The last pane stays, empty. */
export function closePane(sessionId: string | null): void {
  const { panes, focus } = arranged;
  const at = panes.indexOf(sessionId);
  if (at < 0) return;
  if (panes.length <= 2) setSolo(false);
  if (panes.length === 2 && !viewing()) reveal(false);
  if (panes.length === 1) {
    if (narrow()) setPane("list");
    return arrange({ tree: null, panes: [null], focus: 0 });
  }
  const left = focus > at || focus === panes.length - 1;
  const rest = <Kind,>(all: Kind[]) => all.filter((_, index) => index !== at);
  const next = { tree: without(arranged.tree, at), panes: rest(panes), focus: left ? focus - 1 : focus };
  if (narrow() && !next.panes[next.focus]) setPane("list");
  arrange(next);
}

/** Explicit navigation must also uncover the selected pane. */
function revealPane() {
  if (panelOver() || (narrow() && panel())) showPanel(null);
  if (viewing() && !docked()) hideViewer();
}

export function showPane(sessionId: string | null) {
  if (arranged.panes.includes(sessionId)) visitThread(sessionId);
  focusPane(sessionId);
  returnToChat();
}

/** Close an overlay without treating the return to the composer as a visit. */
export function returnToChat() {
  revealPane();
  setPane("chat");
}

/** Focus can come from a close button or keyboard traversal. Keep reminders intact. */
export function focusPane(sessionId: string | null): void {
  const at = arranged.panes.indexOf(sessionId);
  if (at >= 0 && at !== arranged.focus) arrange({ ...arranged, focus: at });
}

/** Reorder the contents while keeping the layout in place. */
export function movePane(from: number, to: number): void {
  const { panes, focus } = arranged;
  if (from === to || Math.min(from, to) < 0 || Math.max(from, to) >= panes.length) return;
  const moved = <T,>(source: T[]) => {
    const result = source.slice();
    result.splice(to, 0, ...result.splice(from, 1));
    return result;
  };
  const next = moved(panes);
  arrange({ ...arranged, panes: next, focus: next.indexOf(panes[focus]) });
}

const PANEL_KEY = profileKey("weft.panel");

const savedPanel = localStorage.getItem(PANEL_KEY);
export const PANEL_GROUPS = {
  tree: ["files", "tree", "git"],
  memory: ["memory", "extensions"],
} as const;
export type PanelGroup = keyof typeof PANEL_GROUPS;
export type PanelTab = (typeof PANEL_GROUPS)[PanelGroup][number];
export const groupOf = (tab: PanelTab): PanelGroup => tab === "memory" || tab === "extensions" ? "memory" : "tree";
let contextTab: PanelTab = "memory";
export const panelTarget = (group: PanelGroup) => group === "memory" ? contextTab : PANEL_GROUPS[group][0];

/** The tab of the side panel about the session the user is in, or null while it is shut. */
export const [panel, setPanelTab] = createSignal<PanelTab | null>(
  Object.values(PANEL_GROUPS).flat().find((tab) => tab === savedPanel) ?? null,
);

export const [extensionKind, setExtensionKind] = createSignal<ExtensionKind>();

export function showPanel(tab: PanelTab | null, kind?: ExtensionKind): void {
  setExtensionKind(kind);
  setPanelTab(tab);
  if (tab) {
    if (groupOf(tab) === "memory") contextTab = tab;
    localStorage.setItem(PANEL_KEY, tab);
  } else localStorage.removeItem(PANEL_KEY);
  setPane(tab ? "panel" : "chat");
}

/** Something the viewer has open: a file from a session's machine (under
 *  `name`, where it is kept under another; at `line`, where one was asked
 *  for), diffs already in hand, diffs git is asked for, or a terminal on a
 *  session's machine (with `start`, one whose shell is still to be started). */
export type Viewing =
  | { kind: "file"; sessionId: string; path: string; name?: string; line?: number; commit?: string; symbol?: SymbolPosition; siblings?: Picture[] }
  | { kind: "diff"; sessionId: string; title: string; diffs: FileDiff[] }
  | { kind: "git"; sessionId: string; title: string; commit?: string; path?: string; range?: ReviewRange }
  | { kind: "terminal"; machineId: string; cwd: string; termId: string; start: boolean; login?: CliLogin };

// A Git tab follows the patch being read. Keep the caller's starting
// location intact so Back still restores the right file.
type GitTab = Extract<Viewing, { kind: "git" }>;
type PatchPath = () => string | undefined;
type Patch = { path: PatchPath; follow: (read: PatchPath) => () => void };
const patches = new WeakMap<GitTab, Patch>();
export function currentPatch(tab: GitTab): Patch {
  const existing = patches.get(tab);
  if (existing) return existing;
  const initial = () => tab.path;
  const [read, setRead] = createSignal<PatchPath>(() => initial);
  const patch: Patch = {
    path: () => read()(),
    follow(source) {
      setRead(() => source);
      return () => setRead((current) => current === source ? initial : current);
    },
  };
  patches.set(tab, patch);
  return patch;
}

/** Old read-only tabs make room for new ones. Terminals and unsent
 * comments stay open until the user closes them. */
const MOST_OPEN = 24;
const drafts = new WeakSet<Viewing>();
const [draftVersion, updateDrafts] = createSignal(0);
export function protectReview(tab: Viewing, pending: boolean) {
  if (drafts.has(tab) === pending) return;
  if (pending) drafts.add(tab);
  else drafts.delete(tab);
  queueMicrotask(() => updateDrafts((version) => version + 1));
}
export function hasReview(tab: Viewing) {
  draftVersion();
  return drafts.has(tab);
}

export async function dismissReview(tab: Viewing, close: () => void) {
  if (!drafts.has(tab) || await confirm(t.review.discardOne, t.review.discard)) close();
}

export async function dismissViews() {
  const count = open.filter((tab) => drafts.has(tab)).length;
  if (!count || await confirm(t.review.discardAll(count), t.review.discard)) closeViews();
}

/** What the viewer has open, in the order it was opened, and the one that
 *  shows. As they are; the signals follow them. */
let open: Viewing[] = [];
const preserve = (tab: Viewing) => tab.kind === "terminal" || drafts.has(tab);
// A configuration may contain secrets. Its unsaved text and revision
// stay in this window, including while switching sections or machines.
type HarnessConfig = Extract<Reply, { kind: "harness_config" }>;
export function configBuffer() {
  return { file: createSignal<HarnessConfig>(), saving: createSignal(false), problem: createSignal("") };
}
interface ConfigDraft {
  machine: string;
  name: string;
  cli: Cli;
  buffer: ReturnType<typeof configBuffer>;
  text: string;
}
export const configDrafts = new Map<string, ConfigDraft>();
export const [configKeys, setConfigKeys] = createSignal<string[]>([]);
export function keepConfig(id: string, draft?: ConfigDraft) {
  const size = configDrafts.size;
  if (draft) configDrafts.set(id, draft);
  else configDrafts.delete(id);
  if (size !== configDrafts.size) setConfigKeys([...configDrafts.keys()]);
}
export const hasUnfinishedWork = (reload = false) =>
  !!configDrafts.size || open.some(preserve) || hasPanelDraft() || hasUnfinishedAnswers(undefined, reload);
let current: Viewing | null = null;
let lastViewer: Viewing | null = null;
let shells: Extract<Viewing, { kind: "terminal" }>[] = [];
export const lastShell = (machine: string) => shells.find((tab) => tab.machineId === machine);
const [openedNow, setOpened] = createSignal<Viewing[]>([]);
const [viewingNow, setViewingNow] = createSignal<Viewing | null>(null);

export const opened = openedNow;
/** What the viewer shows, or null while nothing is open. */
export const viewing = viewingNow;
// Explicitly reselecting a terminal also gives its shell the keyboard.
const [terminalFocus, focusTerminal] = createSignal<{ id: string }>();
export { terminalFocus };

// A lookup belongs to this visit, even if the same tab is opened again
// while a language server is still answering.
let visit = 0;
let wantsFocus = false;
// A slow file, symbol lookup or terminal font must not take the keyboard
// back after the user has started doing something else.
function movedOn(event: Event) {
  if (event instanceof KeyboardEvent && (event.key === "Control" || event.key === "Meta")) return;
  if (event.type !== "keydown" && event.target instanceof Element) {
    const region = event.target.closest(".side, .dock, .panel, .panes, .workspace-bar");
    if (region) area = region.matches(".side") ? "list" : region.matches(".dock") ? "viewer" :
      region.matches(".panel") ? "panel" : "chat";
  }
  // Placing focus on an overlay while its terminal loads is part of opening it.
  if (event.type === "focusin" && event.target instanceof HTMLElement && event.target.classList.contains("dock")) return;
  wantsFocus = false;
  visit++;
}
for (const event of ["focusin", "pointerdown", "keydown"]) window.addEventListener(event, movedOn, true);
export function mayFocusViewer() {
  return wantsFocus && !!current && !untrack(modal);
}

export function currentVisit() {
  const id = visit;
  return () => id === visit;
}

function show(list: Viewing[], shown: Viewing | null, focus = true): void {
  wantsFocus = focus && !!shown && (shown !== current || list === open);
  if (wantsFocus && shown?.kind === "terminal") focusTerminal({ id: shown.termId });
  if (shown !== current) {
    visit++;
    request(undefined);
  }
  shells = shells.filter((one) => one !== shown && list.includes(one));
  if (shown?.kind === "terminal") shells.unshift(shown);
  open = list;
  if (!list.length) setFileGroup(undefined);
  current = shown;
  if (shown) {
    lastViewer = shown;
    // The desktop drawer sits above the viewer. A phone keeps the file
    // tree underneath so Back returns to the same directory and scroll.
    if (!narrow() && hasPanel() && (overlay(true) || (shown.kind === "git" && panel() === "git"))) showPanel(null);
  } else {
    reveal(false);
    expandViewer(false);
    if (!lastViewer || !list.includes(lastViewer)) lastViewer = list.at(-1) ?? null;
  }
  if (shown && focus) area = "viewer";
  setOpened(list);
  setViewingNow(shown);
}

/** Keeping tabs mounted preserves scroll, selections, reviews and terminal buffers. */
export const hideViewer = () => show(open, null);
export function restoreViewer() {
  if (lastViewer) show(open, lastViewer);
}

export type WorkMode = "chat" | "compare" | "review";
// Compare restores the viewer and clears the manual sidebar override.
const canCompareBelow = () => areaHeight() >= PANE_HEIGHT + DOCK_HEIGHT;
export const canCompare = () => canCompareBelow() || width() - reduced() >= PANE_MIN + DOCK_MIN;
export const workMode = (): WorkMode => !viewing() ? "chat" : docked() ? "compare" : "review";
export function changeMode(mode: WorkMode) {
  if (mode === "chat") return hideViewer();
  if (!current) restoreViewer();
  if (mode === "compare") {
    reveal(false);
    if (hasPanel() && !canCompareBelow() && width() - reduced() < PANE_MIN + DOCK_MIN + PANEL_MIN) showPanel(null);
  }
  expandViewer(mode === "review");
}

export function revealSession(id: string): void {
  // A notification opens the conversation even when a narrow pane was
  // displaying a wake editor. Keep its draft.
  const reveal = () => {
    closeThreadPanel(id);
    setZoomed(null);
    select(id);
  };
  if (untrack(dialog)?.kind === "loom") setDialog(null, reveal);
  else reveal();
}

function same(a: Viewing, b: Viewing): boolean {
  if (a.kind === "file") return b.kind === "file" && a.sessionId === b.sessionId && a.commit === b.commit &&
    (a.path === b.path || !a.commit && sessionFile(a.sessionId, a.path) === sessionFile(b.sessionId, b.path));
  if (a.kind === "diff") return b.kind === "diff" && a.sessionId === b.sessionId && a.title === b.title &&
    a.diffs.length === b.diffs.length && a.diffs.every((left, i) => {
      const right = b.diffs[i];
      const x = left.source, y = right.source;
      return left.path === right.path && left.patch === right.patch &&
        (x === y || !!x && !!y && x.id === y.id && x.seq === y.seq && x.ord === y.ord && x.index === y.index);
    });
  if (a.kind === "terminal") return b.kind === "terminal" && a.machineId === b.machineId && a.termId === b.termId;
  return b.kind === "git" && a.sessionId === b.sessionId && a.commit === b.commit &&
    a.range?.directory === b.range?.directory && a.range?.branch === b.range?.branch &&
    a.range?.base === b.range?.base && a.range?.target === b.range?.target &&
    a.range?.incremental === b.range?.incremental && a.range?.previous?.at === b.range?.previous?.at;
}

type Destination = Extract<Viewing, { kind: "file" | "git" }>;
const [requested, request] = createSignal<{ tab: Viewing; destination: Destination }>();

// A symbol is a one-shot command, never tab state or history.
function position<T extends Viewing>(next: T): T {
  return next.kind === "file" && next.symbol ? { ...next, symbol: undefined } : next;
}

const handled = new WeakSet<object>();

export function takeSymbol(target: Destination) {
  const command = requested();
  if (!command || command.destination !== target || target.kind !== "file" || !target.symbol || handled.has(command)) return;
  handled.add(command);
  return target.symbol;
}

const [fileGroup, setFileGroup] = createSignal<{ count: number }>();
export { fileGroup };
const displayed = new WeakSet<Viewing>();
export function markDisplayed(tabs: Viewing[]) {
  for (const tab of tabs) displayed.add(tab);
  return () => { for (const tab of tabs) displayed.delete(tab); };
}

/** Bring the chosen readers together in one update. Reuse open tabs so
 *  an existing comment, in-file search or terminal survives the change. */
export function viewTogether(sessionId: string, files: { path: string; name?: string }[]) {
  if (files.length < 2 || files.length > 4) return;
  const group: Viewing[] = [];
  for (const { path, name } of files) {
    const tab: Viewing = { kind: "file", sessionId, path, name };
    if (!group.some((one) => same(one, tab))) group.push(open.find((one) => same(one, tab)) ?? tab);
  }
  const rest = open.filter((one) => !group.includes(one));
  show([...roomFor(rest, group.length), ...group], group[group.length - 1]);
  setFileGroup({ count: group.length });
}

function roomFor(tabs: Viewing[], count: number) {
  let extra = tabs.length + count - MOST_OPEN;
  if (extra <= 0) return tabs;
  return tabs.filter((one) => {
    if (!extra || preserve(one) || one === current || displayed.has(one)) return true;
    extra--;
    return false;
  });
}

/** A new position inside an open file keeps its source, search and selection. */
export function view(next: Viewing): void {
  const had = open.find((one) => same(one, next));
  const replace = next.kind === "file" && had?.kind === "file" && !drafts.has(had) &&
    next.siblings && next.siblings !== had.siblings;
  const tab = !had || replace ? position(next) : had;
  if (!had) {
    show([...roomFor(open, 1), tab], tab);
  } else show(replace ? open.map((one) => one === had ? tab : one) : open, tab);
  if (next.kind === "file" && next.line !== undefined || next.kind === "git" && next.path) {
    visit++;
    request({ tab, destination: next });
  }
}

type Step = { from: Destination; to: Destination };
const past: Step[] = [];
const future: Step[] = [];
const [historySize, setHistorySize] = createSignal({ back: 0, forward: 0 });
export { historySize, requested };
const changed = () => setHistorySize({ back: past.length, forward: future.length });

export function jumpTo(next: Destination, from: Destination) {
  if (past.length >= 32) past.shift();
  future.length = 0;
  past.push({ from: position(from), to: position(next) });
  changed();
  view(next);
}

export function jumpBack() {
  const step = past.pop();
  if (!step) return;
  future.push(step);
  changed();
  view(step.from);
}

export function jumpForward() {
  const step = future.pop();
  if (!step) return;
  past.push(step);
  changed();
  view(step.to);
}

/** Replace a finished shell in the same tab, giving it a new session identity. */
export function replaceView(old: Viewing, next: Viewing): void {
  if (open.includes(old)) show(open.map((entry) => entry === old ? next : entry), next);
}

/** Shows one of what the viewer has open. */
export function showView(one: Viewing): void {
  if (open.includes(one)) show(open, one);
}

/** Clicking inside a visible reader changes the toolbar's target without
 *  moving focus away from a selection, comment, form field or terminal. */
export function focusView(one: Viewing): void {
  if (current && one !== current && open.includes(one)) show(open, one, false);
}

export function moveView(one: Viewing, to: number): void {
  const from = open.indexOf(one);
  if (from < 0 || to < 0 || to >= open.length || to === from) return;
  open = open.slice();
  open.splice(from, 1);
  open.splice(to, 0, one);
  setOpened(open);
}

/** Shuts one of what the viewer has open; its neighbour shows instead. */
export function closeView(one: Viewing): void {
  const at = open.indexOf(one);
  if (at < 0) return;
  if (requested()?.tab === one) request(undefined);
  const rest = open.filter((each) => each !== one);
  show(rest, current === one ? (rest[Math.min(at, rest.length - 1)] ?? null) : current);
}

/** Shuts the viewer. */
export function closeViews(): void {
  past.length = future.length = 0;
  request(undefined);
  changed();
  show([], null);
}

export function hasSessionWork(id: string) {
  return hasPanelDraft(id) || hasUnfinishedAnswers(id) ||
    open.some((tab) => "sessionId" in tab && tab.sessionId === id && drafts.has(tab));
}

export function closeSessionViews(sessionId: string): void {
  forgetPanel(sessionId);
  for (const list of [past, future]) {
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i].from.sessionId === sessionId || list[i].to.sessionId === sessionId) list.splice(i, 1);
    }
  }
  if (requested()?.destination.sessionId === sessionId) request(undefined);
  changed();
  const current = zoomed();
  if (current?.sessionId === sessionId) setZoomed(null);
  if (pinnedPreview()?.sessionId === sessionId) setPinnedPreview(null);
  for (const entry of open) {
    if ("sessionId" in entry && entry.sessionId === sessionId) closeView(entry);
  }
}

const DOCK_KEY = profileKey("weft.dock");
const LOWER_KEY = profileKey("weft.lower");
const [lowerShare, setLowerShare] = createSignal(Number(localStorage.getItem(LOWER_KEY)) || 0.52);

/** The part of the room between the list and the panel the viewer takes. */
const [dockShare, setDockShare] = createSignal(Number(localStorage.getItem(DOCK_KEY)) || 0.59);

// Keep the split tree when a small window or a focused pane hides neighbours.
export const paneFrame = createMemo<ReturnType<typeof frame>>((previous) => {
  const { tree, focus } = layout();
  const { w, h } = space(hasPanel());
  return frame(tree, focus, narrow() || singlePane() ? 0 : w, h, previous?.mask);
});
export const shown = () => [...paneFrame().boxes.keys()].map((i) => layout().panes[i]);

export function resizePane(cut: number, offset: number | null, keep: boolean) {
  const line = paneFrame().lines.get(cut);
  if (!line) return;
  const distance = offset === null ? line.length / 2 : offset - line.start + SEAM / 2;
  const part = Math.max(line.low, Math.min(line.high, distance)) / line.length;
  arrange({ ...arranged, tree: adjust(arranged.tree, cut, part) }, keep);
}

/** Measure from the grid edge, including the gutters between panes. */
export function resizeDock(distance: number | null, keep: boolean): void {
  const lower = dockBelow();
  const panel = lower ? 0 : sideWidths().panel;
  const available = lower ? areaHeight() : width() - listWidth() - panel;
  const part = distance === null ? 0.5 : (distance - panel) / available;
  const share = Math.min(Math.max(part, 0.1), 0.9);
  (lower ? setLowerShare : setDockShare)(share);
  if (keep) localStorage.setItem(lower ? LOWER_KEY : DOCK_KEY, String(share));
}

/** Whether the viewer stands beside the panes; else it lies over them. */
export const docked = (): boolean => !narrow() && !focusedViewer() && (dockBelow() || fitsRight(hasPanel()));

/** The widths of the viewer and the panel beside the panes, in px. */
export const sideWidths = () => beside(hasPanel());

export type Picture = { path: string; label: string; name?: string };
export type Slide = Picture | { url: string; label: string; blob?: Blob };
export type Drawing = {
  kind: "drawing"; svg: string; source: string; sessionId: string;
};
type Preview = Drawing | {
  kind: "image"; sessionId: string; slides: Slide[]; index: number; pending?: AbortController;
  expanded?: () => Picture[] | undefined; paged?: boolean;
};
export type Zoomed = Preview & { origin?: { node: WeakRef<Element>; opened: boolean } };

// Keep one pinned preview in memory as the reader changes threads.
export const [pinnedPreview, setPinnedPreview] = createSignal<Zoomed | null>(null);

export const [zoomed, setZoomed] = createSignal<Zoomed | null>(null);

// A preview may outlive its message, file tab or draft. Never retain their DOM.
export function openPreview(preview: Preview, source?: Element | null) {
  const origin = source ? { node: new WeakRef(source), opened: false } : undefined;
  setZoomed({ ...preview, origin });
}

export function pinPreview(preview: Zoomed) {
  const id = selected() || preview.sessionId;
  if (id && narrow()) {
    closeThreadPanel(id);
    setZoomed(null);
  }
  if (id && !selected()) displayThread(id);
  else returnToChat();
  setPinnedPreview(preview);
}

export function diagramPinned(sessionId: string, source: string) {
  const preview = pinnedPreview();
  return preview?.kind === "drawing" && preview.sessionId === sessionId && preview.source === source;
}

export function showDiagram(sessionId: string, source: string, svg: string, pin: boolean, origin?: Element | null) {
  const drawing: Drawing = { kind: "drawing", sessionId, source, svg };
  if (!pin) openPreview(drawing, origin);
  else if (diagramPinned(sessionId, source)) setPinnedPreview(null);
  else pinPreview(drawing);
}

const FOLDED_KEY = profileKey("weft.folded");

function keptIds(key: string): string[] {
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    if (Array.isArray(kept)) return kept.filter((id) => typeof id === "string");
  } catch {
    // Nothing kept, or not in this form.
  }
  return [];
}

/** The groups collapsed in this device's list. */
let foldedNow = keptIds(FOLDED_KEY);
const [folded, setFolded] = createSignal(foldedNow);

export const isFolded = (projectId: string): boolean => folded().includes(projectId);

/** Toggles one branch of the sidebar. */
export function fold(projectId: string): void {
  foldedNow = foldedNow.includes(projectId)
    ? foldedNow.filter((id) => id !== projectId)
    : [...foldedNow, projectId];
  setFolded(foldedNow);
  localStorage.setItem(FOLDED_KEY, JSON.stringify(foldedNow));
}

export type Dialog =
  | { kind: "settings"; machineId?: string }
  | { kind: "recovery" }
  | { kind: "usage" }
  | { kind: "loom" }
  | { kind: "shared" }
  | { kind: "terminal"; machineId?: string }
  | { kind: "context"; thread: Session; reading?: ContextUsage; usage?: Usage }
  | { kind: "project"; project: Project | null; machineId?: string; copyId?: string }
  | { kind: "fresh"; thread: Session }
  | { kind: "session"; project: Project; preset?: Preset; thread?: Session; model?: string }
  | { kind: "local"; preset: Preset; project: Project; choice?: ThreadSelection }
  | { kind: "search"; sessionId?: string }
  | null;

const [dialog, changeDialog] = createSignal<Dialog>(null);
const [closingGame, setClosingGame] = createSignal(false);
export { dialog, closingGame };

// A sidebar action or notification can replace the game without using its close button.
let leaveGame: (() => Promise<boolean>) | undefined;
export function beforeGameClose(check: () => Promise<boolean>) {
  leaveGame = check;
  return () => { if (leaveGame === check) leaveGame = undefined; };
}

export function setDialog(next: Dialog | ((current: Dialog) => Dialog), after?: () => void) {
  const open = untrack(dialog), check = leaveGame;
  const commit = () => { changeDialog(next); after?.(); };
  if (!check || open?.kind !== "loom" || typeof next === "function") return commit();
  if (untrack(closingGame)) return Promise.resolve(false);
  setClosingGame(true);
  return check().then(accepted => {
    if (!accepted || check !== leaveGame || open !== dialog()) return false;
    commit();
    return true;
  }).finally(() => setClosingGame(false));
}

/** Snapshot the run id when the dialog opens. A second device may move
 *  the thread before this one submits its changes. */
export function switchRun(thread: Session, model?: string) {
  const project = projectOf(thread);
  if (project) return setDialog({ kind: "session", project, model, thread: { ...thread } });
}

/** A message the user asked to be taken to. The pane of its session
 *  scrolls to it, marks it for a moment and clears this. */
export const [sought, setSought] = createSignal<{ sessionId: string; itemId: string } | null>(null);

/** Shows a session at one of its messages. */
export function seek(sessionId: string, itemId: string): void {
  select(sessionId);
  setSought({ sessionId, itemId });
}

/** A question that waits for a yes or a no before something is undone for good. */
export interface Asking {
  text: string;
  /** Names the deed; the button that does it. */
  action: string;
  settle(yes: boolean): void;
}

export const [asking, setAsking] = createSignal<Asking | null>(null);

/** Asks the user whether to go ahead with `action`. */
export function confirm(text: string, action: string): Promise<boolean> {
  return new Promise((resolve) => {
    const settle = (yes: boolean) => {
      setAsking(null);
      resolve(yes);
    };
    setAsking({ text, action, settle });
  });
}

// Use the same visibility rules for focus, keyboard shortcuts and read receipts.
export const writing = () => typing() && !narrow();
export const panelLayer = createMemo(() => !writing() && panelOver());
export const viewerLayer = createMemo(() => !writing() && !!viewing() && !docked());
export const modal = () => !!(asking() || zoomed() || dialog());

/** Whether the user is looking at this session right now. */
export function looking(sessionId: string): boolean {
  return present() && !modal() && !panelLayer() && !viewerLayer() && (!narrow() || pane() === "chat") &&
    shown().includes(sessionId);
}
