import assert from "node:assert/strict";
import { test } from "node:test";
import { advance, boosted, CAPACITY, castOn, collect, COLUMNS, finished, goldAt, LIVES, PICKS, position,
  readCollection, route, ROWS, runScore, stitch, tally } from "../src/lib/loom.ts";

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

function rush(picks) {
  let round = castOn(42, true);
  const path = route(round.seed, true);
  for (const [i, pick] of [...picks].entries()) {
    round = stitch(round, path, pick === "1" ? path[i] : 1 - path[i]);
  }
  assert.equal(round.stitches, picks);
  return round;
}

test("gold is optional, requires a switch from a clean line and speeds exactly two crossings", () => {
  for (let seed = 0; seed < 100; seed++) {
    const path = route(seed, true);
    for (let i = 0; i < PICKS; i++) {
      if (goldAt(i)) assert.equal(path[i], path[i - 1]);
    }
  }
  const slow = rush("111"), fast = rush("112");
  const path = route(slow.seed, true);
  assert.ok(advance(fast, path, 20).phase > advance(slow, path, 20).phase);
  assert.equal(runScore(fast).points - runScore(slow).points, 20);
  assert.equal(boosted(rush("1121")), true);
  assert.equal(boosted(rush("11211")), false);
  assert.equal(boosted(rush("112111".repeat(3) + "121211")), false);
});

test("a clean line with all gold restores one spool, streaks raise the multiplier and misses reset it", () => {
  const opening = "012111";
  assert.equal(runScore(rush(opening)).lives, LIVES - 1);
  assert.equal(runScore(rush(opening + "111111")).lives, LIVES - 1);
  const healed = rush(opening + "112111");
  const restored = readCollection(JSON.stringify({ ...readCollection(null), round: healed })).round;
  assert.deepEqual(restored, healed);
  assert.equal(runScore(restored).refilled, true);
  assert.equal(runScore(restored).lives, LIVES);
  assert.equal(runScore(restored).multiplier, 2);
  assert.equal(runScore(rush(healed.stitches + "0")).multiplier, 1);
  assert.equal(runScore(rush("112111".repeat(3) + "121111")).lives, LIVES);
  assert.equal(runScore(rush(opening + "111111".repeat(2) + "121111")).lives, LIVES - 1);
});

test("the third knot ends a rush immediately and saves only the record", () => {
  const lost = rush("0020"), path = route(lost.seed, true);
  assert.ok(finished(lost));
  assert.equal(advance(lost, path, 100), lost);
  assert.equal(stitch(lost, path, 0), lost);
  const shelf = collect({ ...readCollection(null), round: lost }, lost);
  assert.equal(shelf.round, undefined);
  assert.equal(shelf.record, 30);
  assert.deepEqual(shelf.pieces, []);
  const retry = castOn(lost.seed, true);
  assert.equal(runScore(retry).lives, LIVES);
  assert.deepEqual(route(retry.seed, retry.rush), path);
});

test("gold and safe finishes share the album without lowering the record", () => {
  const gold = rush("112111".repeat(3) + "121211".repeat(5));
  const safe = rush("1".repeat(PICKS));
  assert.deepEqual(runScore(gold), { lives: LIVES, points: 1980, gold: 13, multiplier: 3, refilled: false });
  assert.equal(runScore(safe).points, 1260);
  const shelf = collect(collect(readCollection(null), gold), safe);
  assert.equal(shelf.record, 1980);
  assert.equal(shelf.pieces.length, 2);
  assert.deepEqual(readCollection(JSON.stringify(shelf)).pieces, shelf.pieces);
});

test("old collections remain playable and impossible rush logs are rejected", () => {
  const legacy = { manual: false, sound: true, dock: false, pieces: [], round: castOn(1) };
  assert.deepEqual(readCollection(JSON.stringify(legacy)), legacy);
  for (const stitches of ["2", "110", "0020", "11x"]) {
    const round = { ...castOn(5, true), stitches };
    assert.throws(() => readCollection(JSON.stringify({ ...legacy, round })));
  }
  assert.throws(() => readCollection(JSON.stringify({ ...legacy, record: -1 })));
});
