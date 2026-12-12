// The system's way back (Android's button or gesture, a mouse's back key)
// shuts what is on top: a picture looked at closely, a question, a dialog,
// a viewer that lies over the sessions, then the panel and the session of a
// narrow window. Each of them
// is an entry in the window's history, so the app is left only from the list.

import { createEffect, untrack } from "solid-js";

import {
  asking,
  closeViews,
  dialog,
  docked,
  narrow,
  pane,
  setDialog,
  setPane,
  setZoomed,
  showPanel,
  viewing,
  zoomed,
} from "./ui";

/** What is open, from the bottom up: each entry shuts one. */
function layers(): (() => void)[] {
  const open: (() => void)[] = [];
  if (narrow() && pane() !== "list") open.push(() => setPane("list"));
  if (narrow() && pane() === "panel") open.push(() => showPanel(null));
  if (viewing() && !docked()) open.push(closeViews);
  if (dialog()) open.push(() => setDialog(null));
  const ask = asking();
  if (ask) open.push(() => ask.settle(false));
  if (zoomed()) open.push(() => setZoomed(null));
  return open;
}

/** Keeps the window's history as deep as what is open, and shuts the top
 *  when the user goes back. Called once, by the workbench. */
export function followBack(): void {
  /** How many entries of the history are ours. */
  let held = 0;
  /** Moves in the history that were made here, not by the user. */
  let own = 0;
  history.replaceState({ weft: 0 }, "");
  createEffect(
    () => layers().length,
    (depth) => {
      for (let level = held + 1; level <= depth; level++) history.pushState({ weft: level }, "");
      if (depth < held) {
        own += 1;
        history.go(depth - held);
      }
      held = depth;
    },
  );
  const onPop = (event: PopStateEvent) => {
    if (own > 0) {
      own -= 1;
      return;
    }
    const open = untrack(layers);
    const level = Number((event.state as { weft?: number } | null)?.weft ?? 0);
    // Forward, to an entry whose layer is gone: back to where things are.
    if (level > open.length) {
      own += 1;
      history.go(open.length - level);
    }
    held = Math.min(level, open.length);
    for (const shut of open.slice(held).reverse()) shut();
  };
  window.addEventListener("popstate", onPop);
}
