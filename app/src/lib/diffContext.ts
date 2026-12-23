import type { DiffGap, DiffLine } from "./diff";

export const CONTEXT_STEP = 20;

export interface DiffRow {
  left?: DiffLine;
  right?: DiffLine;
  gap?: DiffGap;
  hidden?: number;
}

export interface DiffOffsets {
  items: DiffRow[];
  tops: number[];
}

// Resolving the EOF gap can replace the row array without changing any
// source lines. Carry measured heights across refreshes of the same blocks.
export function diffOffsets(items: DiffRow[], size: number, previous?: DiffOffsets): DiffOffsets {
  const tops = [0];
  const same = (index: number) => {
    const before = previous?.items[index];
    const row = items[index];
    return before && before.left === row.left && before.right === row.right && before.gap === row.gap;
  };
  for (let i = 0; i < items.length; i += size) {
    const end = Math.min(i + size, items.length);
    const block = i / size;
    const kept = previous && same(i) && same(end - 1) && Math.min(i + size, previous.items.length) === end;
    const height = kept ? previous.tops[block + 1] - previous.tops[block] : (end - i) * 20;
    tops.push(tops[block] + height);
  }
  return { items, tops };
}

export interface Expansion {
  top: DiffRow[];
  bottom: DiffRow[];
}

/** Git omits identical runs on both sides. Only the pinned old blob is
 * needed, even when the new side was a working file that has since moved. */
export function contextLines(text: string, patch: DiffLine[]): string[] | undefined {
  // git_blob bounds the bytes. Also bound arrays for newline-heavy input
  // and individual lines that could otherwise dominate a whole page.
  const limit = 100_000;
  if (text.length > 2_000_000 || text.includes("\0")) return;
  const lines = text ? text.replace(/\r?\n$/, "").split(/\r?\n/, limit + 1) : [];
  if (lines.length > limit || lines.some((line) => line.length > 32_768)) return;
  for (const line of patch) {
    if (line.before !== undefined && lines[line.before - 1] !== line.text) return;
  }
  return lines;
}

export function remaining(gap: DiffGap, source?: string[], shown?: Expansion) {
  const count = gap.count ?? (source && source.length - gap.before + 1);
  if (count === undefined) return;
  return Math.max(0, count - (shown?.top.length ?? 0) - (shown?.bottom.length ?? 0));
}

export function expandGap(gap: DiffGap, source: string[], shown: Expansion | undefined, up: boolean, budget: number) {
  const { top, bottom } = shown ?? { top: [], bottom: [] };
  const left = remaining(gap, source, shown)!;
  const count = Math.min(left, CONTEXT_STEP, budget);
  const offset = top.length + (up ? left - count : 0);
  // Keep the row object too. Replacing a selected row when a different
  // gap opens would discard the browser's range.
  const added = Array.from({ length: count }, (_, i): DiffRow => {
    const before = gap.before + offset + i;
    const after = gap.after + offset + i;
    const line: DiffLine = { kind: "same", before, after, text: source[before - 1] };
    return { left: line, right: line };
  });
  return up ? { top, bottom: [...added, ...bottom] } : { top: [...top, ...added], bottom };
}

/** Insert one full-width control per gap after pairing changes. Both
 * layouts share the same line objects, expansion state and line numbers. */
export function contextRows(
  rows: DiffRow[], gaps: Map<DiffLine | undefined, DiffGap>, source: string[] | undefined,
  expanded: Map<DiffGap, Expansion>,
) {
  if (!gaps.size) return rows;
  const output: DiffRow[] = [];
  const insert = (gap?: DiffGap) => {
    if (!gap) return;
    const shown = expanded.get(gap);
    if (shown) output.push(...shown.top);
    const hidden = remaining(gap, source, shown);
    if (hidden !== 0) output.push({ gap, hidden });
    if (shown) output.push(...shown.bottom);
  };
  for (const row of rows) {
    if (row.left?.kind === "hunk") insert(gaps.get(row.left));
    output.push(row);
  }
  insert(gaps.get(undefined));
  return output;
}
