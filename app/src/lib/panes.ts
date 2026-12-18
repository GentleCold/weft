// In-order leaves use the separately stored thread order. Moving a thread
// between slots never needs to rebuild its view or change a divider.
export type Axis = "columns" | "rows";
export type Arrangement = Axis | "rightStack" | "topPair" | "grid";
export type Tree = { axis: Axis; part: number; first: Tree; second: Tree } | null;
export const MAX_PANES = 6;
const branch = (axis: Axis, first: Tree, second: Tree, part = .5): Tree => ({ axis, part, first, second });
const leaves = (tree: Tree): number => tree ? leaves(tree.first) + leaves(tree.second) : 1;

// Validate depth before traversing a saved tree. A malformed preference
// must never lose the session list.
export function validTree(tree: Tree, count: number): boolean {
  const visit = (node: Tree, depth: number): number => {
    if (node === null) return 1;
    if (!node || depth >= count || !["columns", "rows"].includes(node.axis) ||
      !Number.isFinite(node.part) || node.part <= 0 || node.part >= 1) return NaN;
    return visit(node.first, depth + 1) + visit(node.second, depth + 1);
  };
  return count <= MAX_PANES && visit(tree, 1) === count;
}

export function arrangement(mode: Arrangement, count: number, sizes?: number[]): Tree {
  if (count < 2) return null;
  if (mode === "columns" || mode === "rows") {
    const total = sizes?.reduce((n, v) => n + v, 0);
    const part = total ? sizes![0] / total : 1 / count;
    return branch(mode, null, arrangement(mode, count - 1, sizes?.slice(1)), part);
  }
  if (mode === "topPair") return branch("rows", arrangement("columns", count - 1), null);
  const left = mode === "grid" ? Math.ceil(count / 2) : 1;
  return branch("columns", arrangement("rows", left), arrangement("rows", count - left));
}

export function sameShape(a: Tree, b: Tree): boolean {
  return a && b ? a.axis === b.axis && sameShape(a.first, b.first) && sameShape(a.second, b.second) : a === b;
}

export function divide(tree: Tree, index: number, axis: Axis): Tree {
  if (!tree) return branch(axis, null, null);
  const at = leaves(tree.first);
  return index < at ? { ...tree, first: divide(tree.first, index, axis) } :
    { ...tree, second: divide(tree.second, index - at, axis) };
}

export function without(tree: Tree, index: number): Tree {
  if (!tree) return null;
  const at = leaves(tree.first);
  if (index < at) return tree.first ? { ...tree, first: without(tree.first, index) } : tree.second;
  return tree.second ? { ...tree, second: without(tree.second, index - at) } : tree.first;
}

// Cut numbers are boundaries between consecutive leaves, starting at one.
export function adjust(tree: Tree, cut: number, part: number): Tree {
  if (!tree) return null;
  const at = leaves(tree.first);
  if (cut === at) return { ...tree, part };
  return cut < at ? { ...tree, first: adjust(tree.first, cut, part) } :
    { ...tree, second: adjust(tree.second, cut - at, part) };
}

type Size = { w: number; h: number };
type Box = Size & { x: number; y: number };
type Region = Size & { index: number; children?: [Region, Region]; split?: NonNullable<Tree> };
export type Divider = Box & {
  horizontal: boolean; start: number; length: number; low: number; high: number;
};
export const SEAM = 8;
export const PANE_MIN = 380;
export const PANE_HEIGHT = 288;

function measure(tree: Tree, index: number, mask: number): Region | undefined {
  if (!tree) return mask & (1 << index) ? { index, w: PANE_MIN + SEAM, h: PANE_HEIGHT + SEAM } : undefined;
  const cut = index + leaves(tree.first);
  const a = measure(tree.first, index, mask), b = measure(tree.second, cut, mask);
  if (!a || !b) return a ?? b;
  const across = tree.axis === "columns";
  return {
    index: cut, children: [a, b], split: tree,
    w: across ? a.w + b.w : Math.max(a.w, b.w),
    h: across ? Math.max(a.h, b.h) : a.h + b.h,
  };
}

export function minimum(tree: Tree): Size {
  const { w, h } = measure(tree, 0, -1)!;
  return { w, h };
}

function countBits(mask: number) {
  let count = 0;
  for (; mask; mask &= mask - 1) count++;
  return count;
}

// Six panes give at most 32 candidates containing the focus. Prefer the
// current subset on a tie so changing focus never shifts visible panes.
export function frame(tree: Tree, focus: number, w: number, h: number, prior = 0) {
  const required = 1 << focus, all = (1 << leaves(tree)) - 1;
  let mask = required, best = 0;
  for (let bits = all; bits; bits--) {
    if (!(bits & required)) continue;
    const region = measure(tree, 0, bits)!;
    if (region.w > w || region.h > h) continue;
    const score = countBits(bits) * (MAX_PANES + 1) + countBits(bits & prior);
    if (score > best) { mask = bits; best = score; }
    if (bits === all) break;
  }

  const boxes = new Map<number, Box>(), lines = new Map<number, Divider>();
  const place = (region: Region, rect: Box) => {
    const { index, split, children } = region;
    if (!split || !children) {
      boxes.set(index, { ...rect, w: rect.w - SEAM, h: rect.h - SEAM });
      return;
    }
    const [a, b] = children;
    const horizontal = split.axis === "rows";
    const axis = horizontal ? "h" : "w", origin = horizontal ? "y" : "x";
    const length = rect[axis], start = rect[origin], low = a[axis], high = length - b[axis];
    const part = Math.max(low, Math.min(high, Math.round(length * split.part)));
    const edge = start + part;
    lines.set(index, {
      ...rect, w: rect.w - SEAM, h: rect.h - SEAM, [origin]: edge - SEAM / 2, [axis]: 0,
      horizontal, start, length, low, high,
    });
    place(a, { ...rect, [axis]: part });
    place(b, { ...rect, [origin]: edge, [axis]: length - part });
  };
  place(measure(tree, 0, mask)!, { x: 0, y: 0, w, h });
  return { mask, boxes, lines };
}
