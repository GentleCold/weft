import { createEffect, createMemo, createSignal, onSettled, untrack } from "solid-js";

import {
  expandViewer, fileGroup, focusedViewer, markDisplayed, narrow, opened, panel, readerSpace, showPanel, viewing, type Viewing,
} from "./ui";

export type FileLayout = "single" | "columns" | "rows" | "grid";

const MIN_WIDTH = 320;
const MIN_HEIGHT = 212;
const GAP = 6;

// Show adjacent tabs in strip order. Changing focus within a split never
// moves its neighbours. If space runs out, keep the selected tab visible.
export function fileLayout(body: () => HTMLElement) {
  const [wanted, setWanted] = createSignal<FileLayout>("single");
  const [bounds, setBounds] = createSignal({ width: 0, height: 0 });
  const [across, setAcross] = createSignal(.5);
  const [down, setDown] = createSignal(.5);
  const [limit, setLimit] = createSignal(4);
  onSettled(() => {
    const watch = new ResizeObserver(([{ contentRect }]) => {
      if (contentRect.width && contentRect.height) setBounds(contentRect);
    });
    watch.observe(body());
    return () => watch.disconnect();
  });
  const fits = (mode: FileLayout, width: number, height: number) =>
    (mode === "single" || mode === "rows" || width >= 2 * MIN_WIDTH + GAP) &&
    (mode === "single" || mode === "columns" || height >= 2 * MIN_HEIGHT + GAP);
  const possible = (mode: FileLayout, withPanel = false) => {
    const { width, height } = readerSpace(withPanel);
    return fits(mode, width, height);
  };
  const mode = createMemo((): FileLayout => {
    const { width, height } = bounds();
    const count = opened().length;
    const choice = wanted();
    if (count < 2) return "single";
    if (choice === "grid" && (count < 3 || !fits(choice, width, height))) {
      if (fits("columns", width, height)) return "columns";
      if (fits("rows", width, height)) return "rows";
    }
    return fits(choice, width, height) ? choice : "single";
  });
  const columns = () => mode() === "columns" || mode() === "grid";
  const rows = () => mode() === "rows" || mode() === "grid";
  const count = () => mode() === "grid" ? limit() : mode() === "single" ? 1 : 2;
  const first = createMemo((prior = 0): number => {
    const list = opened();
    const active = viewing();
    if (!active) return prior;
    const at = list.indexOf(active);
    return Math.max(0, Math.min(list.length - count(), at, Math.max(prior, at + 1 - count())));
  });
  const shown = createMemo(() => viewing() ? opened().slice(first(), first() + count()) : []);
  createEffect(shown, markDisplayed);
  const slot = (tab: Viewing) => shown().indexOf(tab);
  const choose = (choice: FileLayout, capacity = 4) => {
    setLimit(capacity);
    setWanted(choice);
    if (narrow() || fits(choice, body().clientWidth, body().clientHeight)) return;
    // Make room for an explicit side-by-side comparison. A narrower
    // window later collapses it without destroying the other readers.
    if (!focusedViewer()) expandViewer(true);
    if (panel() && !possible(choice, true)) showPanel(null);
  };
  createEffect(fileGroup, (group) => {
    if (!group) return;
    untrack(() => {
      const pair = narrow() && possible("rows") ? "rows" : "columns";
      choose(group.count < 2 ? "single" : group.count === 2 ? pair : "grid", group.count);
    });
  });
  const length = (horizontal: boolean) => (horizontal ? bounds().height : bounds().width) - GAP;
  const track = (horizontal: boolean) => {
    const size = length(horizontal);
    const min = horizontal ? MIN_HEIGHT : MIN_WIDTH;
    return Math.max(min, Math.min(size - min, Math.round(size * (horizontal ? down() : across()))));
  };
  const axis = (horizontal: boolean) => ({
    class: "file-divider",
    horizontal,
    edge: (line: HTMLElement) => line.getBoundingClientRect()[horizontal ? "top" : "left"],
    onMove: (_: HTMLElement, position: number) => {
      const start = body().getBoundingClientRect()[horizontal ? "top" : "left"];
      const size = length(horizontal);
      const min = horizontal ? MIN_HEIGHT : MIN_WIDTH;
      const value = Math.max(min, Math.min(size - min, position - start - GAP / 2));
      (horizontal ? setDown : setAcross)(value / size);
    },
    onReset: () => (horizontal ? setDown : setAcross)(.5),
  });
  return { mode, wanted, possible, choose, columns, rows, slot, axis, style: () => ({
    "--gap": GAP + "px",
    "--left": track(false) + "px",
    "--top": track(true) + "px",
  }) };
}
