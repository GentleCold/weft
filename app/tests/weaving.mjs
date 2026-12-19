import { test } from "node:test";
import assert from "node:assert/strict";
import {
  beat, crossing, distance, GOLD, hint, KEEP, LIMIT, optimal, palettes, patterns, raised, readStudio,
  rowLimit, sample, shaft, stars, startWork, streak, swap, target, unbound, weave, widths, wif,
} from "../src/lib/weaving.ts";

test("adjacent exchanges have the same minimum as an exhaustive search", () => {
  for (const n of [4, 5, 6]) {
    for (let a = 1; a < (1 << n) - 1; a++) {
      const visited = new Map([[a, 0]]);
      for (const [from, steps] of visited) {
        for (let j = 0; j < n - 1; j++) {
          const to = swap(from, j);
          assert.equal(swap(to, j), from);
          if (!visited.has(to)) visited.set(to, steps + 1);
        }
      }
      for (let b = 1; b < (1 << n) - 1; b++) assert.equal(distance(a, b), visited.get(b) ?? Infinity);
    }
  }
});

test("every preset binds all shafts and its puzzle is solvable with exactly the advertised steps", () => {
  assert.equal(patterns.length, 24);
  assert.equal(palettes.length, 12);
  for (const [index, plan] of patterns.entries()) {
    const { lifts, shafts, threading } = plan;
    assert.equal(new Set(threading).size, shafts);
    for (let i = 0; i < shafts; i++) {
      assert(lifts.some(n => raised(n, i)));
      assert(lifts.some(n => !raised(n, i)));
    }
    let w = startWork("puzzle", index);
    const minimum = optimal(index);
    assert(Number.isFinite(minimum) && minimum > 0);
    assert.equal(weave(w), w);
    for (let n = 0; n < rowLimit("puzzle"); n++) {
      const goal = target(index, n);
      while (w.lift !== goal.lift) {
        const step = hint(w);
        assert(step >= 0 && step < shafts - 1 && w.moves < minimum);
        w = { ...w, lift: swap(w.lift, step), moves: w.moves + 1 };
      }
      assert.equal(hint(w), undefined);
      w = weave(w);
      assert.deepEqual(w.rows[n], goal);
    }
    assert.equal(w.moves, minimum);
    assert.equal(stars(w), 3);
    assert.equal(stars({ ...w, moves: minimum + 2 }), 2);
    assert.equal(stars({ ...w, moves: minimum + 4 }), 1);
    assert.equal(weave(w), w);
  }
});

test("an actual lift and yarn, including a mistake, determine both faces of each crossing", () => {
  for (const [pattern] of patterns.entries()) {
    for (const ends of widths) {
      const w = startWork("free", pattern, 0, ends);
      const lift = w.lift ^ ((1 << patterns[pattern].shafts) - 1);
      const cloth = weave({ ...w, lift, yarn: GOLD });
      assert.deepEqual(w.rows, []);
      assert.notEqual(cloth.rows[0].lift, target(pattern, 0).lift);
      for (let x = 0; x < ends; x++) {
        const front = crossing(cloth, x, 0);
        assert.deepEqual(front, { warp: w.warp[x], weft: GOLD, over: raised(lift, shaft(w, x)) });
        assert.deepEqual(crossing(cloth, ends - 1 - x, 0, true), { ...front, over: !front.over });
      }
    }
  }
});

test("the running loom rewards timing, weaves gold every fourth hit and keeps missed picks", () => {
  let w = startWork("cross", 20);
  for (let i = 0; i < 8; i++) {
    assert(beat(w) > 0);
    const ready = { ...w, lift: target(20, i).lift };
    assert.equal(weave(ready, 1).points - weave(ready).points, 50);
    assert.equal(weave({ ...ready, manual: true }, 1).points, weave(ready).points);
    w = weave(ready, .8);
    assert.equal(w.rows[i].yarn === GOLD, (i + 1) % 4 === 0);
  }
  const missed = weave(w);
  assert.equal(missed.rows.at(-1).lift, w.lift);
  assert.equal(missed.points, w.points);
  assert.equal(streak(missed), 0);
});

test("a WIF lift plan reproduces each physical end, pick and palette in loom order", () => {
  for (const [index, plan] of patterns.entries()) {
    const cloth = sample(startWork("free", index, index % palettes.length, 48));
    cloth.rows[3] = { lift: 1, yarn: GOLD };
    cloth.warp[1] = GOLD;
    const sections = {};
    let current;
    for (const line of wif(cloth).split("\r\n")) {
      if (line.startsWith("[")) current = sections[line.slice(1, -1)] = {};
      else if (line) {
        const [k, v] = line.split("=");
        current[k] = v;
      }
    }
    assert.equal(sections.WIF.Version, "1.1");
    assert.equal(+sections.WEAVING.Shafts, plan.shafts);
    assert.equal(+sections.WARP.Threads, cloth.ends);
    assert.equal(+sections.WEFT.Threads, cloth.rows.length);
    for (const [i, color] of palettes[cloth.palette].entries()) {
      assert.equal(sections["COLOR TABLE"][i + 1], color.slice(1).match(/../g).map(c => parseInt(c, 16)).join(","));
    }
    for (const [i, row] of cloth.rows.entries()) {
      const lifted = sections.LIFTPLAN[i + 1].split(",").map(Number);
      assert.equal(+sections["WEFT COLORS"][i + 1], row.yarn + 1);
      for (let j = 1; j <= cloth.ends; j++) {
        const front = crossing(cloth, cloth.ends - j, i);
        assert.equal(front.over, lifted.includes(+sections.THREADING[j]));
        assert.equal(+sections["WARP COLORS"][j], front.warp + 1);
      }
    }
  }
});

test("drafts and finished cloth survive reload, invalid rows and impossible drafts are rejected", () => {
  let w = startWork("free", 3);
  assert.throws(() => wif(w));
  for (let i = 0; i < LIMIT; i++) w = weave(w);
  assert.equal(weave(w), w);
  const free = weave(startWork("free", 2));
  const album = { ...readStudio(null), pieces: [w], drafts: { free } };
  const restore = data => readStudio(JSON.stringify(data));
  assert.deepEqual(restore(album), album);
  for (const draft of [null, w, { ...free, ends: 25 }, { ...free, palette: -1 }, { ...free, warp: [0] },
    { ...free, rows: [{ lift: 0, yarn: 1 }] }, { ...free, rows: [{ lift: 1, yarn: 7 }] }]) {
    assert.throws(() => restore({ ...album, drafts: { free: draft } }));
  }
  assert.throws(() => restore({ ...album, pieces: Array(KEEP + 1).fill(w) }));
  assert.throws(() => restore({ ...album, drafts: { cross: free } }));
});

test("only ends that have crossed to both sides are bound", () => {
  const first = weave(startWork("free", 0));
  assert.equal(unbound(first), first.ends);
  assert.equal(unbound(weave({ ...first, lift: first.rows[0].lift })), first.ends);
  assert.equal(unbound(weave(first)), 0);
  assert.equal(unbound(weave({ ...first, lift: 4 })), 27);
});

test("swapping mid-beat does not buy extra time and invalid clocks cannot resume", () => {
  const start = startWork("cross", 0);
  const draft = { ...start, lift: 5, remaining: .2 };
  assert.equal(beat(draft), beat(start));
  const load = cross => readStudio(JSON.stringify({ ...readStudio(null), drafts: { cross } }));
  assert.equal(load(draft).drafts.cross.remaining, .2);
  assert.equal(weave(draft).remaining, undefined);
  for (const remaining of [-1, 2, "0"]) assert.throws(() => load({ ...draft, remaining }));
});
