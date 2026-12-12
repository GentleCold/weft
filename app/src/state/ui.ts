// What is on screen: the sessions side by side, the part a narrow window
// shows, and the open dialog. Also whether anyone is in front of it.

import { createSignal } from "solid-js";

import type { Bot, FileDiff, Query } from "../proto";

/** A narrow window shows one part at a time. */
export const [pane, setPane] = createSignal<"list" | "chat" | "panel">("list");

const narrowWindow = window.matchMedia("(max-width: 760px)");
const [narrow, setNarrow] = createSignal(narrowWindow.matches);
narrowWindow.addEventListener("change", () => setNarrow(narrowWindow.matches));

const [width, setWidth] = createSignal(window.innerWidth);
window.addEventListener("resize", () => setWidth(window.innerWidth));

/** The sessions on screen side by side, left to right, and the one the user
 *  is in. A pane without a session waits for one to be picked; there is at
 *  most one such pane, and a session shows in at most one. */
interface Layout {
  panes: (string | null)[];
  focus: number;
}

const PANES_KEY = "weft.panes";

function keptLayout(): Layout {
  try {
    const kept = JSON.parse(localStorage.getItem(PANES_KEY) ?? "") as Layout;
    const panes = [...new Set(kept.panes)].filter((shown) => shown === null || typeof shown === "string");
    if (panes.length > 0) return { panes, focus: Math.min(Math.max(0, Math.trunc(kept.focus) || 0), panes.length - 1) };
  } catch {
    // Nothing kept, or not in this form.
  }
  return { panes: [null], focus: 0 };
}

/** The layout as it is; the signal follows it. */
let arranged = keptLayout();
const [layout, setLayout] = createSignal(arranged);

function arrange(next: Layout): void {
  arranged = next;
  setLayout(next);
  localStorage.setItem(PANES_KEY, JSON.stringify(next));
}

/** The session of the pane the user is in. */
export const selected = (): string | null => layout().panes[layout().focus] ?? null;

/** How many panes there are, on screen or not. */
export const paneCount = (): number => layout().panes.length;

// The widths the workbench gives the list and the panel in app.css, and the
// least a pane is of use at.
const LIST_WIDTH = 332;
const panelWidth = () => Math.max(300, 0.26 * width());
const PANE_MIN = 380;

/** How many panes the window has room for. */
function room(withPanel: boolean): number {
  if (narrow()) return 1;
  return Math.max(1, Math.floor((width() - LIST_WIDTH - (withPanel ? panelWidth() : 0)) / PANE_MIN));
}

/** The panes on screen: as many as there is room for, the one the user is
 *  in among them. The rest come back when the window has room again. */
export function shown(): (string | null)[] {
  const { panes, focus } = layout();
  const fit = room(panel() !== null);
  const first = Math.max(0, focus - fit + 1);
  return panes.slice(first, first + fit);
}

/** Whether the window has room for one more pane, with the panel shut. */
export const canSplit = (): boolean => layout().panes.length < room(false);

/** Shows a session: in the pane it already has, or else in the one the user is in. */
export function select(sessionId: string): void {
  const { panes, focus } = arranged;
  const at = panes.indexOf(sessionId);
  const taken = panes.map((had, index) => (index === focus ? sessionId : had));
  arrange(at >= 0 ? { panes, focus: at } : { panes: taken, focus });
  setPane("chat");
}

/** Opens a pane to the right of the one that shows `beside`, for `sessionId`
 *  or to wait for a session to be picked, and puts the user in it. Without
 *  room for one more pane the session takes the pane the user is in. The
 *  panel shuts when it would push the new pane off the screen. */
export function split(beside: string | null, sessionId: string | null = null): void {
  const { panes } = arranged;
  const has = panes.indexOf(sessionId);
  if (has >= 0) arrange({ panes, focus: has });
  else if (canSplit()) {
    const at = panes.indexOf(beside) + 1 || panes.length;
    arrange({ panes: [...panes.slice(0, at), sessionId, ...panes.slice(at)], focus: at });
  } else if (sessionId) return select(sessionId);
  if (panel() && arranged.panes.length > room(true)) showPanel(null);
  setPane("chat");
}

/** Shuts the pane that shows `sessionId`. The last pane stays, empty. */
export function closePane(sessionId: string | null): void {
  const { panes, focus } = arranged;
  const at = panes.indexOf(sessionId);
  if (at < 0) return;
  if (panes.length === 1) return arrange({ panes: [null], focus: 0 });
  const left = focus > at || focus === panes.length - 1;
  arrange({ panes: panes.filter((_, index) => index !== at), focus: left ? focus - 1 : focus });
}

/** Puts the user in the pane that shows `sessionId`. */
export function focusPane(sessionId: string | null): void {
  const at = arranged.panes.indexOf(sessionId);
  if (at >= 0 && at !== arranged.focus) arrange({ panes: arranged.panes, focus: at });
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

/** The user still counts as being here this long after the last touch. */
const IDLE_AFTER = 120_000;

/** True while the user is at this device: the app is in front, has the
 *  focus and was touched lately. An open window alone does not count, or a
 *  session would be read by an empty chair. */
export const [present, setPresent] = createSignal(false);

const presenceListeners: (() => void)[] = [];
/** Calls `listener` whenever the user arrives at or leaves this device. */
export function onPresence(listener: () => void): void {
  presenceListeners.push(listener);
}

let focused = document.hasFocus();
let touched = Date.now();
let here = false;
let idleTimer: number | undefined;

/** `present` as a plain value, right even in the moment it changes. */
export const atDevice = (): boolean => here;

function checkPresence(): void {
  const rest = touched + IDLE_AFTER - Date.now();
  const now = document.visibilityState === "visible" && focused && rest > 0;
  window.clearTimeout(idleTimer);
  if (now) idleTimer = window.setTimeout(checkPresence, rest);
  if (now === here) return;
  here = now;
  setPresent(now);
  for (const listener of presenceListeners) listener();
}

/** The user did something in the app, which also proves it has the focus. */
function touch(): void {
  touched = Date.now();
  focused = true;
  if (!here) checkPresence();
}

for (const event of ["pointerdown", "pointermove", "keydown", "wheel", "touchstart"]) {
  window.addEventListener(event, touch, { passive: true, capture: true });
}
window.addEventListener("focus", touch);
window.addEventListener("blur", () => {
  focused = false;
  checkPresence();
});
// Coming to the front is something the user did; going to the back ends it.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") touch();
  else checkPresence();
});
checkPresence();

/** Whether the user is looking at this session right now. */
export function looking(sessionId: string): boolean {
  return present() && shown().includes(sessionId) && (!narrow() || pane() === "chat");
}
