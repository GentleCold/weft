import assert from "node:assert/strict";
import { test } from "node:test";
import { railIndex, railWindow, revealTick } from "../src/lib/turnRail.ts";

test("each prompt has its own row and pointer hit area, including partially scrolled rows", () => {
  for (const pitch of [18, 28]) {
    const count = 85;
    const height = 13 * pitch;
    const reached = new Set();
    for (let top = 0; top <= count * pitch - height; top += pitch / 2) {
      const ticks = railWindow(count, pitch, height, top);
      for (let y = .5; y < height; y++) {
        const index = railIndex(count, pitch, top + y);
        assert.ok(ticks.includes(index));
        assert.ok(index * pitch <= top + y && top + y < (index + 1) * pitch);
        reached.add(index);
      }
    }
    assert.equal(reached.size, count);
    assert.equal(railIndex(count, pitch, -1), 0);
    assert.equal(railIndex(count, pitch, count * pitch), 84);
  }
});

test("long rails render a bounded window and keep visible selections in place", () => {
  assert.deepEqual(railWindow(3, 18, 54, 0), [0, 1, 2]);
  const count = 100000;
  const height = 18 * 20;
  for (const index of [0, 1, 40000, 99998, 99999]) {
    const top = revealTick(count, 18, height, 0, index);
    assert.ok(top >= 0 && top <= count * 18 - height);
    assert.ok(index * 18 >= top && (index + 1) * 18 <= top + height);
    assert.equal(revealTick(count, 18, height, top, index), top);
    const ticks = railWindow(count, 18, height, top);
    assert.ok(ticks.includes(index) && ticks.length <= 60);
  }
});
