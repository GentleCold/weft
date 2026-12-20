import assert from "node:assert/strict";
import { test } from "node:test";

import { advance, beat, castOn, collect, KEEP, LIVES, PICKS, readShelf, rhythm, tally } from "../src/lib/loom.ts";

test("opening and closing during the same beat samples the gap at the line, independent of frame rate", () => {
  const play = ms => {
    let round = castOn(156);
    const gaps = rhythm(round.seed);
    for (const [held, duration] of [[true, 1497], [false, 1090], [true, 1150], [false, 600], [true, 227]]) {
      for (let t = 0; t < duration; t += ms) round = advance(round, held, Math.min(ms, duration - t), gaps);
    }
    return round;
  };
  const first = play(1);
  assert.deepEqual(first.picks.slice(0, 3), [100, 0, 100]);
  for (const fps of [24, 30, 60, 120, 144]) {
    const played = play(1000 / fps);
    assert.deepEqual(played.picks, first.picks);
    assert(Math.abs(first.phase - played.phase) < 1e-8);
  }
});

test("every gap can be reached from its predecessor, holding or releasing forever loses", () => {
  for (let seed = 0; seed < 200; seed++) {
    const gaps = rhythm(seed);
    assert.equal(gaps.length, PICKS);
    let round = castOn(seed);
    for (const [i, goal] of gaps.entries()) {
      const ms = (1 - round.phase) * beat(i);
      const distance = goal - round.spread;
      assert(Math.abs(distance) < ms * .215);
      // Run opposite to the target, then reverse. Account for an end stop.
      const start = round.spread;
      const up = distance > 0;
      const first = Math.max((ms - Math.abs(distance) / .215) / 2,
        ms - (up ? goal : 100 - goal) / .215);
      const split = Math.max(0, first);
      const before = advance(round, !up, split, gaps);
      round = advance(before, up, ms - split + 1e-6, gaps);
      assert.equal(round.picks[i], goal, [i, start, goal].join(" "));
    }
    const score = tally(round);
    assert.equal(score.gold, PICKS);
    assert.equal(score.best, PICKS);
    assert(score.done);
    for (const held of [true, false]) {
      let idle = castOn(seed);
      while (!tally(idle).done) idle = advance(idle, held, 16, gaps);
      assert(idle.picks.length < 10 && !tally(idle).lives);
    }
  }
});

test("a near hit breaks the gold chain, a perfect run repairs a spool, and lives are capped", () => {
  const targets = rhythm(17);
  const run = { seed: 17, picks: [0, 0, 100, 54, 15] };
  assert.equal(tally(run).lives, LIVES - 1);
  assert.equal(tally(run).grade, "hit");
  run.picks.push(...targets.slice(5, 9));
  assert.equal(tally(run).grade, "repair");
  assert.equal(tally(run).lives, LIVES);
  run.picks.push(...targets.slice(9));
  assert.equal(tally(run).lives, LIVES);
  assert.equal(tally(run).streak, PICKS - 1);
});

test("a pause retains the sub-beat position, finished pieces and personal best survive a restart", () => {
  const round = advance(castOn(9), true, 215, rhythm(9));
  const initial = { ...readShelf(null), round };
  assert.deepEqual(readShelf(JSON.stringify(initial)), initial);
  let shelf = initial;
  for (let seed = 0; seed < KEEP + 2; seed++) {
    const run = { ...castOn(seed), picks: rhythm(seed) };
    shelf = collect(shelf, run);
  }
  const best = shelf.record;
  shelf = collect(shelf, { ...castOn(4), picks: [0, 100, 0] });
  assert.equal(shelf.record, best);
  assert.equal(shelf.pieces.length, KEEP);
  assert.deepEqual(readShelf(JSON.stringify(shelf)).pieces, shelf.pieces);
  for (const picks of [[0, 100, 0, 50], [101], ["10"], [0, 100, 0]]) {
    assert.throws(() => readShelf(JSON.stringify({ ...initial, round: { ...round, picks } })));
  }
});

test("a delayed release is graded before the crossing even if a frame has already painted", async t => {
  const { registerHooks } = await import("node:module");
  const hooks = registerHooks({
    resolve(name, context, next) {
      if (name === "solid-js") return next(name, { ...context, conditions: ["browser", ...context.conditions] });
      if (name === "../lib/loom") return next(name + ".ts", context);
      if (name === "./pairing") {
        const source = "export const currentProfile=()=>true, leavePending=()=>false, profileKey=key=>key";
        return next("data:text/javascript," + encodeURIComponent(source), context);
      }
      return next(name, context);
    },
  });
  t.after(() => hooks.deregister());
  const { createRoot } = await import("solid-js");
  const { createLoom } = await import("../src/state/loom.ts");
  let clock = 1000, draw, saved, dispose, frame;
  t.mock.method(performance, "now", () => clock);
  globalThis.requestAnimationFrame = callback => { draw = callback; return 1; };
  globalThis.cancelAnimationFrame = () => { draw = undefined; };
  globalThis.localStorage = { getItem: () => null, setItem: (_, value) => { saved = readShelf(value); } };
  t.after(() => {
    delete globalThis.requestAnimationFrame;
    delete globalThis.cancelAnimationFrame;
    delete globalThis.localStorage;
  });
  const game = createRoot(stop => {
    dispose = stop;
    return createLoom(round => { frame = round; });
  });
  game.press(clock);
  const crossing = clock + beat(0) * 1.35;
  for (; clock < crossing + 20; clock += 10) draw(clock);
  assert.deepEqual(frame.picks, [100]);
  game.release(performance.timeOrigin + crossing - 40);
  clock += 80;
  draw(clock);
  assert.deepEqual(saved.round.picks, [91]);
  assert.equal(tally(saved.round).grade, "hit");
  const previous = saved.round.phase;
  clock += 100;
  draw(clock);
  dispose();
  assert(saved.round.phase > previous);
  assert.equal(draw, undefined);
});
