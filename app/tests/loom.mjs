import assert from "node:assert/strict";
import { test } from "node:test";
import { advance, CAPACITY, castOn, collect, COLUMNS, PICKS, position, readCollection, route, ROWS,
  stitch, tally } from "../src/lib/loom.ts";

test("shuttle alternates direction at the selvage without skipping or repeating a stitch", () => {
  const path = route(1234);
  let round = castOn(1234), turns = 0, elapsed = 0;
  for (; elapsed < 65000 && round.stitches.length < PICKS; elapsed += 17) {
    const old = position(round);
    round = advance({ ...round, lane: path[round.stitches.length] }, path, 17);
    const next = position(round);
    assert.ok(next.step >= 0 && next.step <= COLUMNS + 1);
    if (next.row !== old.row) {
      assert.equal(next.row, old.row + 1);
      assert.ok(old.step > COLUMNS + .9 && next.step < .1);
      turns++;
    }
  }
  assert.equal(turns, ROWS - 1);
  assert.ok(elapsed > 40000 && elapsed < 50000);
  assert.deepEqual(tally(round), { score: PICKS, streak: PICKS, best: PICKS });
  assert.deepEqual(advance(round, path, 100), round);
});

test("a saved pass resumes on the same track, even on a turn", () => {
  const path = route(0xffffffff);
  let round = castOn(0xffffffff);
  assert.deepEqual(advance(round, path, 60000), advance(round, path, 100));
  for (let n = 0; n < COLUMNS; ++n) round = stitch(round, path, n === 2 ? 1 - path[n] : path[n]);
  assert.deepEqual(tally(round), { score: 5, streak: 3, best: 3 });
  round.phase = -.53;
  const { round: saved } = readCollection(JSON.stringify({ ...readCollection(null), round }));
  assert.deepEqual(saved, round);
  assert.deepEqual(route(saved.seed), path);
  assert.deepEqual(position(saved), { row: 0, passed: 6, step: 6.47 });
});

test("manual weaving and misses still finish a piece, keeping the most recent patterns", () => {
  let shelf = readCollection(null);
  for (let seed = 0; seed < 100; seed++) {
    const path = route(seed);
    assert.deepEqual(path.slice(0, 2), [0, 1]);
    assert.doesNotMatch(path.join(""), /0000|1111/);
    let round = castOn(seed);
    for (const side of path) round = stitch(round, path, side ? 0 : 1);
    assert.equal(tally(round).score, 0);
    shelf = collect({ ...shelf, round }, round);
    assert.equal(shelf.round, undefined);
  }
  assert.equal(shelf.pieces.length, CAPACITY);
  assert.equal(shelf.pieces[0].seed, 99);
  assert.deepEqual(readCollection(JSON.stringify(shelf)).pieces, shelf.pieces);
});

test("invalid parts cannot become a saved game", () => {
  const shelf = readCollection(null);
  for (const round of [null, { ...castOn(2), lane: 8 }, { ...castOn(2), phase: -.1 },
    { ...castOn(2), stitches: "x" }, { ...castOn(2), stitches: "1".repeat(PICKS) }, castOn(-1)]) {
    assert.throws(() => readCollection(JSON.stringify({ ...shelf, round })));
  }
  assert.throws(() => readCollection(JSON.stringify({ ...shelf, pieces: [castOn(1)] })));
});
