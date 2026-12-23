import { createEffect, createMemo, createSignal } from "solid-js";

import type { DiffRow } from "../lib/diffContext";
import { lowerBound } from "../lib/list";

// Keep one flat set of sibling rows for native selections and review quotes.
// Measure in groups so wrapped lines, gutters and expanded gaps can vary in
// height without reading the layout of every line on every scroll.
export function diffWindow(rows: () => DiffRow[], active: () => boolean, element: () => HTMLElement) {
  const size = 64;
  const blocks = () => Math.ceil(rows().length / size);
  const [range, setRange] = createSignal({ first: 0, end: 3 });
  const first = () => Math.min(range().first, Math.max(0, blocks() - 1));
  const start = () => first() * size;
  const visible = createMemo(() => rows().slice(start(), range().end * size));
  const mount = (index: number) => {
    if (index >= start() && index < start() + visible().length) return;
    const block = Math.floor(index / size);
    setRange({ first: Math.max(0, block - 1), end: block + 2 });
  };
  const offsets = createMemo(() => {
    const count = rows().length;
    return Array.from({ length: blocks() + 1 }, (_, i) => Math.min(i * size, count) * 20);
  });
  let bottom: number | undefined;
  let anchor: { row: Element; top: number; scroll: number } | undefined;
  createEffect(() => active() && [offsets(), first(), visible()] as const, (state) => {
    if (!state) return;
    const [tops, from, shown] = state;
    const lines = element();
    const room = lines.closest<HTMLElement>(".dock-scroll")!;
    const last = tops.length - 1;
    const end = from + Math.ceil(shown.length / size);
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
      if (!room.clientHeight || !lines.clientWidth) return;
      const top = room.getBoundingClientRect().top - lines.getBoundingClientRect().top;
      const low = Math.max(0, lowerBound(tops, top) - 2);
      const high = Math.min(last, lowerBound(tops, top + room.clientHeight) + 1);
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
