import { createEffect, createMemo, createSignal } from "solid-js";

import { diffOffsets, type DiffOffsets, type DiffRow } from "../lib/diffContext";
import { lowerBound } from "../lib/list";

export interface DiffViewport {
  range?: { first: number; end: number };
  offsets?: DiffOffsets;
}

// Keep one flat set of sibling rows for native selections and review quotes.
// Measure in groups so wrapped lines, gutters and expanded gaps can vary in
// height without reading the layout of every line on every scroll.
export function diffWindow(
  rows: () => DiffRow[], active: () => boolean, element: () => HTMLElement, viewport?: DiffViewport,
) {
  const size = 64;
  const blocks = () => Math.ceil(rows().length / size);
  const [range, setRange] = createSignal(viewport?.range ?? { first: 0, end: 3 });
  const first = () => Math.min(range().first, Math.max(0, blocks() - 1));
  const start = () => first() * size;
  const visible = createMemo(() => rows().slice(start(), range().end * size));
  let mounting = false;
  const mount = (index: number) => {
    if (index >= start() && index < start() + visible().length) return;
    // Replacing the mounted rows can temporarily clamp scrollTop. Ignore
    // that scroll until the caller positions the new row in the next frame.
    if (!mounting) requestAnimationFrame(() => { mounting = false; });
    mounting = true;
    const block = Math.floor(index / size);
    setRange({ first: Math.max(0, block - 1), end: block + 2 });
  };
  const offsets = createMemo<DiffOffsets>((previous) => diffOffsets(rows(), size, previous ?? viewport?.offsets));
  let bottom: number | undefined;
  let anchor: { row: Element; top: number; scroll: number } | undefined;
  createEffect(() => active() && [offsets(), first(), visible()] as const, (state) => {
    if (!state) return;
    const [layout, from, shown] = state;
    const { tops } = layout;
    const lines = element();
    const room = lines.closest<HTMLElement>(".dock-scroll")!;
    const last = tops.length - 1;
    const end = from + Math.ceil(shown.length / size);
    if (viewport) {
      viewport.offsets = layout;
      viewport.range = { first: from, end };
    }
    lines.style.paddingBlock = tops[from] + "px " + (tops[last] - tops[end]) + "px";
    if (anchor?.row.isConnected && room.scrollTop === anchor.scroll) {
      room.scrollTop += anchor.row.getBoundingClientRect().top - anchor.top;
    }
    if (room.scrollTop === bottom) room.scrollTop = room.scrollHeight;
    anchor = undefined;
    bottom = undefined;
    if (last <= 3 && from === 0 && end === last) return;

    const measure = () => {
      if (!lines.clientWidth || !room.clientHeight) return;
      const base = lines.getBoundingClientRect().top;
      let delta = 0;
      for (let i = from; i < end; i++) {
        const row = lines.children[Math.min(shown.length, (i + 1 - from) * size) - 1];
        if (!row) return;
        const bottom = row.getBoundingClientRect().bottom - base;
        delta = bottom - tops[i + 1];
        tops[i + 1] = bottom;
      }
      if (delta) for (let i = end + 1; i <= last; i++) tops[i] += delta;
    };
    const follow = () => {
      if (mounting || !room.clientHeight || !lines.clientWidth) return;
      const top = room.getBoundingClientRect().top - lines.getBoundingClientRect().top;
      let low = Math.max(0, lowerBound(tops, top) - 2);
      let high = Math.min(last, lowerBound(tops, top + room.clientHeight) + 1);
      // Keep the native range intact as the reader extends it past the
      // window. Once released, the next scroll sheds the extra rows.
      const selection = window.getSelection();
      if (selection && !selection.isCollapsed && selection.containsNode(lines, true)) {
        const block = (node: Node | null, fallback: number) => {
          if (!node || node === lines || !lines.contains(node)) return fallback;
          while (node.parentNode !== lines) node = node.parentNode!;
          return from + Math.floor(Array.prototype.indexOf.call(lines.children, node) / size);
        };
        const range = selection.getRangeAt(0);
        low = Math.min(low, block(range.startContainer, from));
        high = Math.max(high, block(range.endContainer, end - 1) + 1);
      }
      if (low === from && high === end) return;
      if (high === last && room.scrollTop + room.clientHeight >= room.scrollHeight - 1) {
        bottom = room.scrollTop;
      } else if (low < from && high > from) {
        const row = lines.firstElementChild;
        if (row) anchor = { row, top: row.getBoundingClientRect().top, scroll: room.scrollTop };
      }
      setRange({ first: low, end: high });
    };
    let frame = 0;
    const observer = new ResizeObserver(() => {
      measure();
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(follow);
    });
    observer.observe(lines);
    observer.observe(room);
    room.addEventListener("scroll", follow, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      room.removeEventListener("scroll", follow);
    };
  });
  return { start, visible, mount };
}
