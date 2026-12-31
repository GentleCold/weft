// The system's way back (Android's button or gesture, a mouse's back key)
// shuts what is on top: a picture looked at closely, a question, a dialog,
// a viewer that lies over the sessions, then the panel and the session of a
// narrow window. Each of them
// is an entry in the window's history, so the app is left only from the list.

import { createEffect, createSignal, onCleanup, untrack } from "solid-js";

import { panelOf, closeThreadPanel } from "./thread";
import {
  selected,
  asking,
  hideViewer,
  panelOver,
  dialog,
  pinnedPreview,
  setPinnedPreview,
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

function layer() {
  const [read, write] = createSignal<(() => void) | null>(null);
  function register(close: () => void) {
    write(() => close);
    return () => { write((held) => held === close ? null : held); };
  }
  return [read, register] as const;
}

const [drawer, viewerDrawer] = layer();
const [directory, directoryLayer] = layer();
const [closePreview, previewLayer] = layer();
const [menu, menuLayer] = layer();
const [closeGame, gameLayer] = layer();
const [details, dialogTrail] = createSignal<(() => void)[]>([]);
export const detail = () => details().at(-1);
export { directoryLayer, viewerDrawer, menuLayer, previewLayer, gameLayer, dialogTrail };

/** What is open, from the bottom up: each entry shuts one. */
function layers(): (() => void)[] {
  const open: (() => void)[] = [];
  const leaveDirectory = directory();
  if (leaveDirectory) open.push(leaveDirectory);
  if (narrow() && pane() !== "list") open.push(() => setPane("list"));
  const id = selected();
  if (pinnedPreview() && (!narrow() || pane() !== "list")) open.push(() => setPinnedPreview(null));
  if (id && panelOf(id) && (!narrow() || pane() !== "list")) open.push(() => closeThreadPanel(id));
  if (narrow() && pane() === "panel") open.push(() => showPanel(null));
  if (viewing() && !docked()) open.push(hideViewer);
  const closeDrawer = drawer();
  if (closeDrawer) open.push(closeDrawer);
  if (panelOver()) open.push(() => showPanel(null));
  const game = dialog()?.kind === "loom" && closeGame();
  if (dialog()) open.push(game || (() => setDialog(null)));
  open.push(...details());
  const ask = asking();
  if (ask) open.push(() => ask.settle(false));
  if (zoomed()) open.push(closePreview() ?? (() => setZoomed(null)));
  const dismiss = menu();
  if (dismiss) open.push(dismiss);
  return open;
}

/** Keeps the window's history as deep as what is open, and shuts the top
 *  when the user goes back. Called once, by the workbench. */
export function followBack(): void {
  // history.go() applies asynchronously. If a second panel opens while a
  // previous one is closing, wait for that pop before pushing its entry.
  let adjusting = false;
  history.replaceState({ weft: 0 }, "");
  const sync = (depth: number) => {
    if (adjusting) return;
    const held = history.state?.weft ?? 0;
    for (let level = held + 1; level <= depth; level++) history.pushState({ weft: level }, "");
    if (depth < held) {
      adjusting = true;
      history.go(depth - held);
    }
  };
  createEffect(() => layers().length, sync);
  const onPop = (event: PopStateEvent) => {
    const open = untrack(layers);
    const level = Number((event.state as { weft?: number } | null)?.weft ?? 0);
    if (adjusting || level > open.length) {
      adjusting = false;
      sync(open.length);
      return;
    }
    for (const shut of open.slice(level).reverse()) shut();
  };
  window.addEventListener("popstate", onPop);
  onCleanup(() => window.removeEventListener("popstate", onPop));
}
