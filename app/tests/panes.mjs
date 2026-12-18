import assert from "node:assert/strict";
import { test } from "node:test";
import {
  adjust, arrangement, divide, frame, minimum, sameShape, validTree, without,
  MAX_PANES, PANE_HEIGHT, PANE_MIN, SEAM,
} from "../src/lib/panes.ts";

test("a local split leaves the other column and its share intact", () => {
  const pair = arrangement("columns", 2, [3, 2]);
  const initial = frame(pair, 1, 1150, 768);
  const tree = divide(pair, 1, "rows");
  assert(sameShape(tree, arrangement("rightStack", 3)));
  const out = frame(tree, 2, 1150, 768);
  assert.deepEqual(out.boxes.get(0), initial.boxes.get(0));
  assert.equal(out.lines.get(2).x, 690);
  assert.equal(out.lines.get(2).horizontal, true);
  const after = frame(adjust(tree, 2, .45), 1, 1150, 768);
  assert.deepEqual(out.boxes.get(0), after.boxes.get(0));
  assert.notEqual(out.boxes.get(1).h, after.boxes.get(1).h);
  assert.deepEqual(without(tree, 1), pair);
  assert.deepEqual(without(tree, 2), pair);
  assert.deepEqual(without(tree, 0), arrangement("rows", 2));
});

test("narrowing a mixed tree keeps the focus and restores its layout when room returns", () => {
  const tree = arrangement("grid", 4);
  const wide = frame(tree, 2, 1210, 820);
  const tight = frame(tree, 2, 730, 820, wide.mask);
  assert(tight.boxes.has(2));
  assert.equal(tight.boxes.size, 2);
  for (const at of tight.boxes.keys()) assert.equal(frame(tree, at, 730, 820, tight.mask).mask, tight.mask);
  assert.equal(frame(tree, 3, 320, 212).mask, 8);
  assert.deepEqual(frame(tree, 2, 1210, 820, tight.mask), wide);
});

test("bad split preferences never become geometry", () => {
  const pair = arrangement("rows", 2);
  assert(validTree(JSON.parse(JSON.stringify(pair)), 2));
  for (const part of [0, 1, -1, NaN, Infinity, undefined]) assert(!validTree({ ...pair, part }, 2));
  assert(!validTree(undefined, 1));
  assert(!validTree(pair, 3));
  assert(!validTree({ ...pair, axis: "other" }, 2));
});

test("all split patterns through six panes respect the gutters, including after removal", () => {
  let trees = [null];
  for (let n = 1; n <= MAX_PANES; n++) {
    const next = new Map();
    for (const tree of trees) {
      const { w, h } = minimum(tree);
      const out = frame(tree, 0, w, h);
      assert.equal(out.boxes.size, n);
      assert.equal(out.lines.size, n - 1);
      for (const [index, box] of out.boxes) {
        assert(box.w >= PANE_MIN && box.h >= PANE_HEIGHT);
        assert(box.x + box.w + SEAM <= w && box.y + box.h + SEAM <= h);
        if (n > 1) assert(validTree(without(tree, index), n - 1));
        for (const [j, b] of out.boxes) {
          if (index === j) continue;
          assert(box.x + box.w + SEAM <= b.x || box.y + box.h + SEAM <= b.y ||
            b.x + b.w + SEAM <= box.x || b.y + b.h + SEAM <= box.y);
        }
        if (n < MAX_PANES) for (const axis of ["columns", "rows"]) {
          const split = divide(tree, index, axis);
          next.set(JSON.stringify(split), split);
        }
      }
    }
    trees = [...next.values()];
  }
});
