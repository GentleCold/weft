import assert from "node:assert/strict";
import { test } from "node:test";

import {
  crossing, GOLD, landscapes, palettes, perfect, raised, ribbons, rhythm, textiles, unbound, weave, weaveRush, wif,
} from "../src/lib/weaving.ts";

test("each crossing captures actual spread, binds the warp and reverses on the back", () => {
  const run = { seed: 2, picks: [100, 0, 80, 54, 35] };
  const cloth = weave(run, rhythm(run.seed), perfect);
  assert.equal(unbound(cloth), 0);
  assert.equal(cloth.ends, 42);
  assert.equal(cloth.rows.length, 10);
  assert.equal(cloth.rows.filter(row => row.yarn === GOLD).length, 3);
  for (const [i, pick] of run.picks.entries()) {
    const front = cloth.rows[2 * i], back = cloth.rows[2 * i + 1];
    assert.equal(255 ^ front.lift, back.lift);
    const up = Array.from({ length: 8 }, (_, j) => raised(front.lift, j)).filter(Boolean);
    assert.equal(up.length, Math.round(pick * .06) + 1);
    for (let x = 0; x < cloth.ends; x++) {
      const face = crossing(cloth, x, i);
      assert.deepEqual(crossing(cloth, cloth.ends - x - 1, i, true), { ...face, over: !face.over });
    }
  }
});

test("a WIF lift plan reproduces each physical end, pick and palette in loom order", () => {
  for (const [seed] of palettes.entries()) {
    const picks = rhythm(seed);
    const cloth = weave({ seed, picks }, picks, perfect);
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
    assert.equal(+sections.WEAVING.Shafts, cloth.shafts);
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

test("earlier pieces and partially woven drafts can still be viewed and exported", () => {
  const piece = { pattern: 17, ends: 36, palette: 4, warp: Array(36).fill(3), rows: [{ lift: 7, yarn: 4 }] };
  const raw = JSON.stringify({ pieces: [piece], drafts: { free: piece, cross: { ...piece, rows: [] } } });
  const previous = textiles(raw);
  assert.equal(previous.length, 2);
  assert.equal(previous[0].fabric.threading, "0123454321");
  assert.equal(previous[1].fabric.shafts, 6);
  assert.match(wif(previous[0].fabric), /Shafts=6/);
  assert.equal(unbound(previous[0].fabric), 36);
  assert.throws(() => textiles(raw.replace('"pattern":17', '"pattern":35')));
  assert.throws(() => textiles(raw.replace('"lift":7', '"lift":99')));
  const landscape = { seed: 12, stitches: "120".repeat(16) };
  const round = { seed: 24, stitches: "10" };
  assert.deepEqual(landscapes(JSON.stringify({ pieces: [landscape], round })), [round, landscape]);
  assert.throws(() => landscapes(JSON.stringify({ pieces: [{ seed: -1, stitches: "x" }] })));
});

test("survival runs weave their picks and yarns, previous rhythm records retain their original lift plans", () => {
  const run = { seed: 12, picks: [100, 0, 23, 48, 90] };
  const yarns = [0, 1, GOLD, 4, 2];
  const cloth = weaveRush({ ...run, yarns, points: 250 });
  assert.equal(unbound(cloth), 0);
  assert.deepEqual(cloth.rows.filter((_, i) => i % 2 === 0).map(row => row.yarn), yarns);
  assert.match(wif(cloth), /\[WEFT COLORS\]\r\n1=1\r\n2=6\r\n3=2\r\n4=3\r\n5=7/);
  const old = { seed: 2, picks: rhythm(2) };
  assert.deepEqual(ribbons(JSON.stringify({ pieces: [old], round: run })), [
    weave(run, rhythm(run.seed), perfect), weave(old, old.picks, perfect),
  ]);
  assert.throws(() => ribbons(JSON.stringify({ pieces: [{ seed: 2, picks: [101] }] })));
});

test("ruler crests are distinct and every decorative pick binds on its return pass", () => {
  const crests = new Set();
  for (const motif of [1, 2, 3, ...Array.from({ length: 24 }, (_, i) => i + 10)]) {
    const cloth = weaveRush({ seed: 12, picks: [75], yarns: [3], motifs: [motif] });
    assert.equal(unbound(cloth), 0);
    for (let i = 0; i < cloth.rows.length; i += 2) assert.equal(cloth.rows[i].lift ^ cloth.rows[i + 1].lift, 255);
    if (motif >= 10) crests.add(cloth.rows.map(row => row.lift).join());
    if (motif >= 22) assert.equal(cloth.rows[0].yarn, GOLD);
    assert(wif(cloth).includes("[LIFTPLAN]"));
  }
  assert.equal(crests.size, 24);
});
