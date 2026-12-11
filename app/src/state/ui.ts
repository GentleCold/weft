// What is on screen: the selected session, the pane a narrow window shows,
// and the open dialog.

import { createSignal } from "solid-js";

import type { Bot } from "../proto";

const SELECTED_KEY = "weft.selected";

export const [selected, setSelected] = createSignal<string | null>(localStorage.getItem(SELECTED_KEY));

/** A narrow window shows one pane at a time. */
export const [pane, setPane] = createSignal<"list" | "chat">("list");

export type Dialog = { kind: "settings" } | { kind: "bot"; bot: Bot | null } | null;

export const [dialog, setDialog] = createSignal<Dialog>(null);

/** False while the app is in the background or its tab is hidden. */
export const [visible, setVisible] = createSignal(document.visibilityState === "visible");
document.addEventListener("visibilitychange", () => setVisible(document.visibilityState === "visible"));

/** Shows a session. */
export function select(sessionId: string): void {
  setSelected(sessionId);
  setPane("chat");
  localStorage.setItem(SELECTED_KEY, sessionId);
}
