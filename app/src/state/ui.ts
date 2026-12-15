// What is on screen: the sessions side by side, the part a narrow window
// shows, what the viewer has open, and the open dialog.

import { createSignal } from "solid-js";

import type { SymbolPosition } from "../lib/symbols";
import type { Bot, Cli, FileDiff, Project, Query } from "../proto";
import { profileKey } from "./pairing";
import { present } from "./presence";

/** A narrow window shows one part at a time. */
export const [pane, setPane] = createSignal<"list" | "chat" | "panel">("list");

const narrowWindow = window.matchMedia("(max-width: 760px)");
const [narrowNow, setNarrow] = createSignal(narrowWindow.matches);
/** Whether the window is narrow: a phone, or a window made small. */
export const narrow = narrowNow;
narrowWindow.addEventListener("change", () => setNarrow(narrowWindow.matches));

const [width, setWidth] = createSignal(window.innerWidth);
const [height, setHeight] = createSignal(window.innerHeight);
window.addEventListener("resize", () => {
  setWidth(window.innerWidth);
  setHeight(window.innerHeight);
});

function preference(key: string) {
  const [value, setValue] = createSignal(localStorage.getItem(key) === "true");
  return [value, (next: boolean) => {
    setValue(next);
    localStorage.setItem(key, String(next));
  }] as const;
}

export const [stacked, stackPanes] = preference(profileKey("weft.rows"));
const [bottom, setBottom] = preference(profileKey("weft.bottom"));

/** The sessions on screen side by side, left to right, and the one the user
 *  is in. A pane without a session waits for one to be picked; there is at
 *  most one such pane, and a session shows in at most one. `widths` has one
 *  number per pane: the panes share the room in that proportion. */
interface Layout {
  panes: (string | null)[];
  focus: number;
  widths: number[];
}

const PANES_KEY = profileKey("weft.panes");

function keptLayout(): Layout {
  try {
    const kept = JSON.parse(localStorage.getItem(PANES_KEY) ?? "") as Layout;
    const panes = [...new Set(kept.panes)].filter((shown) => shown === null || typeof shown === "string");
    const focus = Math.min(Math.max(0, Math.trunc(kept.focus) || 0), panes.length - 1);
    const sized =
      Array.isArray(kept.widths) &&
      kept.widths.length === panes.length &&
      kept.widths.every((width) => Number.isFinite(width) && width > 0);
    if (panes.length > 0) return { panes, focus, widths: sized ? kept.widths : panes.map(() => 1) };
  } catch {
    // Nothing kept, or not in this form.
  }
  return { panes: [null], focus: 0, widths: [1] };
}

/** The layout as it is; the signal follows it. */
let arranged = keptLayout();
const [layout, setLayout] = createSignal(arranged);

/** `keep` is false while a width is being dragged: only where it ends is kept. */
function arrange(next: Layout, keep = true): void {
  arranged = next;
  setLayout(next);
  if (keep) localStorage.setItem(PANES_KEY, JSON.stringify(next));
}

/** The session of the pane the user is in. */
export const selected = (): string | null => layout().panes[layout().focus] ?? null;

/** How many panes there are, on screen or not. */
export const paneCount = (): number => layout().panes.length;

// The width of the list in workbench.css, and the least a pane, the panel
// and the viewer are of use at.
const [collapsed, collapse] = preference(profileKey("weft.sidebar"));
export const sidebarHidden = () => collapsed() && !narrow();
export const toggleSidebar = () => collapse(!collapsed());
const listWidth = () => sidebarHidden() ? 0 : 332;
const [panelWidth, setPanelWidth] = createSignal(Number(localStorage.getItem(profileKey("weft.panelWidth"))) || 0);
export function sizePanel(pixels: number, keep: boolean) {
  const size = pixels ? Math.max(PANEL_MIN, Math.min(pixels, width() - listWidth() - PANE_MIN)) : 0;
  setPanelWidth(size);
  if (keep) localStorage.setItem(profileKey("weft.panelWidth"), String(size));
}
const PANEL_MIN = 300;
const DOCK_MIN = 420;
export const PANE_MIN = 380;

export const PANE_HEIGHT = 288;
const DOCK_HEIGHT = 230;

const fitsRight = (withPanel: boolean) => width() - listWidth() - (withPanel ? PANEL_MIN : 0) >= PANE_MIN + DOCK_MIN;
const fitsBelow = () => height() >= PANE_HEIGHT + DOCK_HEIGHT;
const below = (withPanel: boolean) => !narrow() && fitsBelow() && (bottom() || !fitsRight(withPanel));
export const dockBelow = () => below(panel() !== null);
export const canMoveDock = () => !narrow() && fitsBelow() && fitsRight(panel() !== null);
export const moveDock = () => setBottom(!dockBelow());

function beside(withPanel: boolean) {
  const rest = width() - listWidth();
  const wanted = withPanel ? Math.min(Math.max(PANEL_MIN, panelWidth() || 0.26 * width()), Math.max(0, rest - 300)) : 0;
  const visible = !!viewing() && !narrow();
  const across = visible && !below(withPanel) && fitsRight(withPanel);
  const panel = across ? Math.min(wanted, rest - PANE_MIN - DOCK_MIN) : wanted;
  const dock = across ? Math.max(DOCK_MIN, Math.min(dockShare() * (rest - panel), rest - panel - PANE_MIN)) : 0;
  const lower = visible && below(withPanel)
    ? Math.max(DOCK_HEIGHT, Math.min(lowerShare() * height(), height() - PANE_HEIGHT)) : 0;
  return { panel, dock, lower };
}

function room(withPanel: boolean, vertical = stacked()): number {
  if (narrow()) return 1;
  const taken = beside(withPanel);
  const fit = vertical ? (height() - taken.lower) / PANE_HEIGHT : (width() - listWidth() - taken.panel - taken.dock) / PANE_MIN;
  return Math.max(1, Math.floor(fit));
}

/** Where the panes on screen start and end among all of them: as many as
 *  there is room for, the one the user is in among them. */
function onScreen(focus = layout().focus): [number, number] {
  const fit = room(panel() !== null);
  const first = Math.max(0, focus - fit + 1);
  return [first, first + fit];
}

/** The panes on screen. The rest come back when the window has room again. */
export const shown = (): (string | null)[] => layout().panes.slice(...onScreen());

/** The widths of the panes on screen, as parts of the room they share. */
export function shares(): number[] {
  const widths = layout().widths.slice(...onScreen());
  const sum = widths.reduce((sum, width) => sum + width, 0);
  return widths.map((width) => width / sum);
}

/** Moves the line between the pane at `at` on screen and the one to its
 *  right: the left one takes `part` of the room the two have. The other
 *  panes stay as wide as they are. `keep` once the line is let go. */
export function resize(at: number, part: number, keep: boolean): void {
  const left = onScreen(arranged.focus)[0] + at;
  const widths = [...arranged.widths];
  const both = widths[left] + widths[left + 1];
  widths[left] = both * part;
  widths[left + 1] = both - widths[left];
  arrange({ ...arranged, widths }, keep);
}

/** Gives every pane the same width again. */
export function evenPanes(): void {
  arrange({ ...arranged, widths: arranged.panes.map(() => 1) });
}

/** Whether the window has room for one more pane, with the panel shut. */
export const canSplit = (vertical = stacked()): boolean => layout().panes.length < room(false, vertical);

/** Shows a session: in the pane it already has, or else in the one the user is in. */
export function select(sessionId: string): void {
  const { panes, focus } = arranged;
  const at = panes.indexOf(sessionId);
  const taken = panes.map((had, index) => (index === focus ? sessionId : had));
  arrange(at >= 0 ? { ...arranged, focus: at } : { ...arranged, panes: taken });
  setPane("chat");
}

/** Opens a pane to the right of the one that shows `beside`, for `sessionId`
 *  or to wait for a session to be picked, and puts the user in it. The new
 *  pane is as wide as the others are on average. Without
 *  room for one more pane the session takes the pane the user is in. The
 *  panel shuts when it would push the new pane off the screen. */
export function split(beside: string | null, sessionId: string | null = null, vertical = stacked()): void {
  const { panes, widths } = arranged;
  const has = panes.indexOf(sessionId);
  if (has >= 0) arrange({ ...arranged, focus: has });
  else if (canSplit(vertical)) {
    stackPanes(vertical);
    const at = panes.indexOf(beside) + 1 || panes.length;
    const mean = widths.reduce((sum, width) => sum + width, 0) / widths.length;
    arrange({
      panes: [...panes.slice(0, at), sessionId, ...panes.slice(at)],
      focus: at,
      widths: [...widths.slice(0, at), mean, ...widths.slice(at)],
    });
  } else if (sessionId) return select(sessionId);
  if (panel() && arranged.panes.length > room(true, vertical)) showPanel(null);
  setPane("chat");
}

/** Shuts the pane that shows `sessionId`. The last pane stays, empty. */
export function closePane(sessionId: string | null): void {
  const { panes, focus, widths } = arranged;
  const at = panes.indexOf(sessionId);
  if (at < 0) return;
  if (panes.length === 1) return arrange({ panes: [null], focus: 0, widths: [1] });
  const left = focus > at || focus === panes.length - 1;
  const rest = <Kind,>(all: Kind[]) => all.filter((_, index) => index !== at);
  arrange({ panes: rest(panes), focus: left ? focus - 1 : focus, widths: rest(widths) });
}

/** Puts the user in the pane that shows `sessionId`. */
export function focusPane(sessionId: string | null): void {
  const at = arranged.panes.indexOf(sessionId);
  if (at >= 0 && at !== arranged.focus) arrange({ ...arranged, focus: at });
}

const PANEL_KEY = profileKey("weft.panel");

const savedPanel = localStorage.getItem(PANEL_KEY);
export const PANEL_TABS = ["tree", "git", "files", "extensions", "memory"] as const;
export type PanelTab = (typeof PANEL_TABS)[number];

/** The tab of the side panel about the session the user is in, or null while it is shut. */
export const [panel, setPanelTab] = createSignal<PanelTab | null>(
  savedPanel === "changes" ? "git" : PANEL_TABS.find((tab) => tab === savedPanel) ?? null,
);

export function showPanel(tab: PanelTab | null): void {
  setPanelTab(tab);
  if (tab) localStorage.setItem(PANEL_KEY, tab);
  else localStorage.removeItem(PANEL_KEY);
  setPane(tab ? "panel" : "chat");
}

/** Something the viewer has open: a file from a session's machine (under
 *  `name`, where it is kept under another; at `line`, where one was asked
 *  for), diffs already in hand, diffs git is asked for, or a terminal on a
 *  session's machine (with `start`, one whose shell is still to be started). */
export type Viewing =
  | { kind: "file"; sessionId: string; path: string; name?: string; line?: number; commit?: string; symbol?: SymbolPosition; siblings?: Picture[] }
  | { kind: "diff"; sessionId: string; title: string; diffs: FileDiff[] }
  | { kind: "git"; sessionId: string; title: string; query: Query }
  | { kind: "terminal"; machineId: string; cwd: string; termId: string; start: boolean; login?: Cli };

/** The viewer keeps this many open; the one opened first makes room. */
const MOST_OPEN = 24;

/** What the viewer has open, in the order it was opened, and the one that
 *  shows. As they are; the signals follow them. */
let open: Viewing[] = [];
let current: Viewing | null = null;
const [openedNow, setOpened] = createSignal<Viewing[]>([]);
const [viewingNow, setViewingNow] = createSignal<Viewing | null>(null);

export const opened = openedNow;
/** What the viewer shows, or null while nothing is open. */
export const viewing = viewingNow;

function show(list: Viewing[], shown: Viewing | null): void {
  open = list;
  current = shown;
  setOpened(list);
  setViewingNow(shown);
}

export function revealSession(id: string): void {
  if (!docked()) show(open, null);
  setZoomed(null);
  select(id);
}

function same(a: Viewing, b: Viewing): boolean {
  if (a.kind === "file") return b.kind === "file" && a.sessionId === b.sessionId && a.path === b.path && a.commit === b.commit;
  if (a.kind === "diff") return b.kind === "diff" && a.sessionId === b.sessionId && a.title === b.title;
  if (a.kind === "terminal") return b.kind === "terminal" && a.machineId === b.machineId && a.termId === b.termId;
  return b.kind === "git" && a.sessionId === b.sessionId && JSON.stringify(a.query) === JSON.stringify(b.query);
}

/** Shows something in the viewer. What is open already shows where it was
 *  left, unless it is asked for anew: a file at a line, diffs that changed. */
export function view(next: Viewing): void {
  const had = open.find((one) => same(one, next));
  if (!had) return show([...open.slice(open.length < MOST_OPEN ? 0 : 1), next], next);
  const changed = "diffs" in next && "diffs" in had && next.diffs !== had.diffs;
  const anew = next.kind === "file" && had.kind === "file"
    ? next.line !== undefined || next.siblings !== had.siblings
    : changed || (next.kind === "git" && next.query.kind === "git_diff");
  if (anew) show(open.map((one) => (one === had ? next : one)), next);
  else show(open, had);
}

// Keep a bounded jump history, separate from the tab order.
const jumps: Viewing[] = [];
export function jumpTo(next: Viewing, from: Viewing) {
  if (jumps.length >= 32) jumps.shift();
  jumps.push(from);
  view(next);
}

export function jumpBack() {
  const previous = jumps.pop();
  if (previous) view(previous);
}

/** Shows one of what the viewer has open. */
export function showView(one: Viewing): void {
  show(open, one);
}

/** Shuts one of what the viewer has open; its neighbour shows instead. */
export function closeView(one: Viewing): void {
  const at = open.indexOf(one);
  if (at < 0) return;
  const rest = open.filter((each) => each !== one);
  show(rest, current === one ? (rest[Math.min(at, rest.length - 1)] ?? null) : current);
}

/** Shuts the viewer. */
export function closeViews(): void {
  jumps.length = 0;
  show([], null);
}

export function closeSessionViews(sessionId: string): void {
  for (let i = jumps.length - 1; i >= 0; i--) {
    const target = jumps[i];
    if ("sessionId" in target && target.sessionId === sessionId) jumps.splice(i, 1);
  }
  const current = zoomed();
  if (current?.kind === "image" && current.sessionId === sessionId) setZoomed(null);
  for (const entry of open) if ("sessionId" in entry && entry.sessionId === sessionId) closeView(entry);
}

const DOCK_KEY = profileKey("weft.dock");
const LOWER_KEY = profileKey("weft.lower");
const [lowerShare, setLowerShare] = createSignal(Number(localStorage.getItem(LOWER_KEY)) || 0.4);

/** The part of the room between the list and the panel the viewer takes. */
const [dockShare, setDockShare] = createSignal(Number(localStorage.getItem(DOCK_KEY)) || 0.5);

/** Gives the viewer `part` of that room; `keep` once the line is let go. */
export function resizeDock(part: number, keep: boolean): void {
  const share = Math.min(Math.max(part, 0.1), 0.9);
  const lower = dockBelow();
  (lower ? setLowerShare : setDockShare)(share);
  if (keep) localStorage.setItem(lower ? LOWER_KEY : DOCK_KEY, String(share));
}

/** Whether the viewer stands beside the panes; else it lies over them. */
export const docked = (): boolean => !narrow() && (dockBelow() || fitsRight(panel() !== null));

/** The widths of the viewer and the panel beside the panes, in px. */
export const sideWidths = () => beside(panel() !== null);

export type Picture = { path: string; label: string };
export type Slide = Picture | { url: string; label: string };
export type Zoomed =
  | { kind: "image"; sessionId: string; slides: Slide[]; index: number }
  | { kind: "drawing"; svg: string };

export const [zoomed, setZoomed] = createSignal<Zoomed | null>(null);

const FOLDED_KEY = profileKey("weft.folded");

function keptFolded(): string[] {
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(FOLDED_KEY) ?? "");
    if (Array.isArray(kept)) return kept.filter((id) => typeof id === "string");
  } catch {
    // Nothing kept, or not in this form.
  }
  return [];
}

/** The projects whose bots the list on this device hides. */
let foldedNow = keptFolded();
const [folded, setFolded] = createSignal(foldedNow);

export const isFolded = (projectId: string): boolean => folded().includes(projectId);

/** Hides a project's bots in the list, or shows them again. */
export function fold(projectId: string): void {
  foldedNow = foldedNow.includes(projectId)
    ? foldedNow.filter((id) => id !== projectId)
    : [...foldedNow, projectId];
  setFolded(foldedNow);
  localStorage.setItem(FOLDED_KEY, JSON.stringify(foldedNow));
}

export type Dialog =
  | { kind: "settings" }
  | { kind: "trash" }
  | { kind: "project"; project: Project | null; machineId?: string }
  | { kind: "bot"; bot: Bot | null; machineId: string; cli?: Cli }
  | { kind: "session"; project: Project; bot?: Bot }
  | { kind: "local"; bot: Bot; project: Project }
  | { kind: "search" }
  | null;

export const [dialog, setDialog] = createSignal<Dialog>(null);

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

/** Whether the user is looking at this session right now. */
export function looking(sessionId: string): boolean {
  return present() && shown().includes(sessionId) && (!narrow() || pane() === "chat");
}
