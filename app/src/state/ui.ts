// What is on screen: the sessions side by side, the part a narrow window
// shows, and the open dialog.

import { createSignal } from "solid-js";

import type { Bot, FileDiff, Query } from "../proto";
import { present } from "./presence";

/** A narrow window shows one part at a time. */
export const [pane, setPane] = createSignal<"list" | "chat" | "panel">("list");

const narrowWindow = window.matchMedia("(max-width: 760px)");
const [narrow, setNarrow] = createSignal(narrowWindow.matches);
narrowWindow.addEventListener("change", () => setNarrow(narrowWindow.matches));

const [width, setWidth] = createSignal(window.innerWidth);
window.addEventListener("resize", () => setWidth(window.innerWidth));

/** The sessions on screen side by side, left to right, and the one the user
 *  is in. A pane without a session waits for one to be picked; there is at
 *  most one such pane, and a session shows in at most one. `widths` has one
 *  number per pane: the panes share the room in that proportion. */
interface Layout {
  panes: (string | null)[];
  focus: number;
  widths: number[];
}

const PANES_KEY = "weft.panes";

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

// The widths the workbench gives the list and the panel in workbench.css, and the
// least a pane is of use at.
const LIST_WIDTH = 332;
const panelWidth = () => Math.max(300, 0.26 * width());
export const PANE_MIN = 380;

/** How many panes the window has room for. */
function room(withPanel: boolean): number {
  if (narrow()) return 1;
  return Math.max(1, Math.floor((width() - LIST_WIDTH - (withPanel ? panelWidth() : 0)) / PANE_MIN));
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
export const canSplit = (): boolean => layout().panes.length < room(false);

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
export function split(beside: string | null, sessionId: string | null = null): void {
  const { panes, widths } = arranged;
  const has = panes.indexOf(sessionId);
  if (has >= 0) arrange({ ...arranged, focus: has });
  else if (canSplit()) {
    const at = panes.indexOf(beside) + 1 || panes.length;
    const mean = widths.reduce((sum, width) => sum + width, 0) / widths.length;
    arrange({
      panes: [...panes.slice(0, at), sessionId, ...panes.slice(at)],
      focus: at,
      widths: [...widths.slice(0, at), mean, ...widths.slice(at)],
    });
  } else if (sessionId) return select(sessionId);
  if (panel() && arranged.panes.length > room(true)) showPanel(null);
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

const PANEL_KEY = "weft.panel";

export const PANEL_TABS = ["changes", "files", "tree", "git", "extensions"] as const;
export type PanelTab = (typeof PANEL_TABS)[number];

/** The tab of the side panel about the session the user is in, or null while it is shut. */
export const [panel, setPanelTab] = createSignal<PanelTab | null>(
  PANEL_TABS.find((tab) => tab === localStorage.getItem(PANEL_KEY)) ?? null,
);

export function showPanel(tab: PanelTab | null): void {
  setPanelTab(tab);
  if (tab) localStorage.setItem(PANEL_KEY, tab);
  else localStorage.removeItem(PANEL_KEY);
  setPane(tab ? "panel" : "chat");
}

/** What the viewer shows over the workbench: a file from a session's
 *  machine, diffs already in hand, or diffs git is asked for. */
export type Viewing =
  | { kind: "file"; sessionId: string; path: string }
  | { kind: "diff"; title: string; diffs: FileDiff[] }
  | { kind: "git"; sessionId: string; title: string; query: Query };

export const [viewing, setViewing] = createSignal<Viewing | null>(null);

export type Dialog =
  | { kind: "settings" }
  | { kind: "bot"; bot: Bot | null }
  /** A new session of `bot`, somewhere chosen. */
  | { kind: "session"; bot: Bot }
  | null;

export const [dialog, setDialog] = createSignal<Dialog>(null);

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
