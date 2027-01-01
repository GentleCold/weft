import assert from "node:assert/strict";
import { test } from "node:test";

import { registerHooks } from "node:module";
import { arms, arsenal, bosses, enemies, shrines, terrain, variants } from "../src/lib/expedition.ts";

const imports = registerHooks({
  resolve(name, context, next) {
    return next(name === "./knots" || name === "./expedition" || name === "./loom" ? name + ".ts" : name, context);
  },
});
const {
  apply, bonds, chargeRange, command, core, empowered, FINAL, HZ, inside, KEEP, LIMIT, linked, loop, pairs,
  daySeed, readShelf, relics, REDRAW, Rush, SELECT, shelfContent, skills, unlocks, validateReplays, weapons,
} = await import("../src/lib/loom.ts");
const { pattern } = await import("../src/lib/knots.ts");
const { pilot } = await import("../src/lib/pilot.ts");
imports.deregister();

test("a dash can cross the tail, but retracing a line or shaking the pointer cannot close a loop", () => {
  const square = [[0, 0], [50, 0], [100, 0], [100, 100], [20, 100], [20, 40]].map(([x, y]) => ({ x, y }));
  const closed = loop(square, { x: 20, y: -36 });
  assert.equal(closed.area, 8000);
  assert(inside({ x: 40, y: 20 }, closed.points));
  assert(!inside({ x: 0, y: 10 }, closed.points));
  assert(loop(square, { x: 4, y: 5 }));
  assert(!loop(square.map(({ x }) => ({ x, y: 0 })), { x: 0, y: 0 }));
  assert(!loop(square.map(({ x, y }) => ({ x: x / 10, y: y / 10 })), { x: 0, y: 0 }));
});

test("each recipe requires both skills and a third rank, in either order", () => {
  assert.equal(core.length, 24);
  assert.equal(bonds.length, 24);
  assert.deepEqual(new Set(Object.values(pairs).flat()), new Set(core));
  assert.equal(new Set(bonds.map(key => [...pairs[key]].sort().join("+"))).size, bonds.length);
  for (const key of bonds) {
    const [a, b] = pairs[key];
    assert(!linked({ [a]: 3 }, key));
    const pair = { [a]: 1, [b]: 1 };
    assert(!linked(pair, key));
    for (const skill of [a, b]) assert(unlocks(pair, skill).includes(key));
    const g = new Rush(2);
    g.build = pair;
    g.choices = [b];
    g.choose(0);
    assert(g.has(key));
    assert(!unlocks(g.build, a).includes(key));
  }
});

test("offers stop time, cap ranks and allow three distinct redraws", () => {
  const g = new Rush(42);
  g.build.needle = 3;
  g.xp = g.goal;
  g.step(0);
  for (let i = 0; i < 3; i++) {
    const before = [...g.choices];
    assert.equal(new Set(before).size, 3);
    assert(!before.includes("needle"));
    assert(!apply(g, command(0, false)));
    assert(apply(g, REDRAW));
    assert(!before.some(key => g.choices.includes(key)));
    assert.equal(g.tick, 1);
  }
  assert(!apply(g, REDRAW));
  assert(!apply(g, SELECT - 2));
  assert(!apply(g, SELECT + 3));
  const choice = g.choices[1];
  assert(apply(g, SELECT + 1));
  assert.equal(g.rank(choice), 1);
  assert(!apply(g, SELECT));
});

test("crossing a projectile turns it into fiber, dash immunity expires and a shield blocks just one hit", () => {
  const g = new Rush(31);
  g.bugs.length = 0;
  g.shots.push({ side: "enemy", x: 46, y: 0, vx: 0, vy: 0, left: 1 });
  g.step(0, true);
  assert.equal(g.event, "thread");
  assert.equal(g.shots.length, 0);
  assert.equal(g.fibers[0].value, 2);
  const origin = { ...g.player };
  const trap = () => {
    g.hazards.push({ ...g.player, radius: 10, ends: g.time });
    g.step(undefined, true);
  };
  trap();
  assert.deepEqual(g.player, origin);
  assert.equal(g.hp, g.max);
  g.build.shield = 1;
  for (let i = 0; i < HZ / 2; i++) g.step();
  trap();
  assert(g.shield > 0);
  assert.equal(g.hp, g.max);
  for (let i = 0; i < 36; i++) g.step();
  trap();
  assert.equal(g.hp, g.max - 1);
});

test("the opening dash has a full tail lifetime regardless of idle time before departure", () => {
  for (const idle of [0, 1, 77, 110]) {
    const g = new Rush(1);
    const move = (direction, count) => {
      for (let i = 0; i < count; i++) {
        if (g.choices.length) g.choose(0);
        g.step(direction);
      }
    };
    move(undefined, idle);
    g.buildings = [{ x: 74, y: 24, lit: false, kind: "well" }];
    g.step(0, true);
    move(Math.PI / 2, 10);
    move(Math.PI, 10);
    move(-Math.PI / 2, 11);
    assert.equal(g.loops, 1);
  }
});

test("cutters and snares detect the midpoint between the distant ends of a dash", () => {
  for (const kind of ["mite", "shear"]) {
    const g = new Rush(8);
    g.build = { silk: 2, dye: 1 };
    g.active.add("snare");
    const bug = g.bugs[0];
    Object.assign(bug, { kind, x: 47, y: 0 });
    g.trail = [{ ...g.player, time: 0 }];
    g.facing = 0;
    g.step(undefined, true);
    if (kind === "shear") {
      assert.equal(g.trail.length, 1);
      assert.equal(g.trail[0].x, 94);
    } else {
      assert.equal(bug.stain, 2);
      assert.equal(g.trail.length, 2);
    }
  }
});

test("three effective loops release a wave and draw distant pickups, empty loops earn nothing", () => {
  const g = new Rush(3);
  g.bugs = [];
  g.buildings = [];
  const ring = () => {
    g.trail = square();
    g.stitch();
  };
  ring();
  assert.equal(g.loops, 0);
  assert.equal(g.chain, 0);
  g.fibers = [{ x: 500, y: 0, value: 1, pull: false }];
  for (let i = 0; i < 3; i++) {
    g.drop({ x: 40, y: 40 }, 1);
    ring();
  }
  assert.equal(g.chain, 3);
  assert.equal(g.event, "surge");
  g.loot();
  assert(g.fibers[0].pull);
});

test("seam damages outside enemies without inflating the capture count or triggering feast", () => {
  for (const enclosed of [false, true]) {
    const g = new Rush(9);
    g.active.add("seam");
    g.active.add("feast");
    g.hp = 4;
    g.bugs.length = 4;
    for (const bug of g.bugs) Object.assign(bug, { x: enclosed ? 40 : -40, y: 40 });
    g.trail = [[0, 0], [40, 0], [80, 0], [80, 80], [0, 80], [0, 20]].map(([x, y]) => ({ x, y, time: 0 }));
    g.step();
    assert.equal(g.kills, 4);
    assert.equal(g.combo, enclosed ? 4 : 0);
    assert.equal(g.hp, enclosed ? 5 : 4);
  }
});

test("the charge lane ends where an unobstructed attacker stops", () => {
  for (const kind of ["dart", "scissors", "eclipse"]) {
    const g = new Rush(9);
    g.build = {};
    g.bugs.length = 1;
    const attacker = g.bugs[0];
    Object.assign(attacker, { kind, elite: kind !== "dart", x: -100, y: 120, angle: 0, timer: 2 });
    const range = chargeRange(attacker);
    assert(range > 0);
    g.step();
    assert.equal(attacker.x, -100);
    do g.step(); while (attacker.timer <= 0);
    assert.equal(chargeRange(attacker), 0);
    assert(Math.abs(attacker.x + 100 - range) < .001);
    assert.equal(attacker.y, 120);
  }
});

test("all 42 sigils strike, inherit their own element and resonate only with the matching ability", () => {
  assert.equal(new Set(skills).size, 76);
  assert.equal(weapons.size, 51);
  for (const key of arms) {
    const { catalyst, dye } = arsenal.get(key);
    const g = new Rush(9);
    const [a, b] = g.bugs;
    g.bugs = [a, b];
    Object.assign(a, { x: 52, y: 0, hp: 1000 });
    Object.assign(b, { x: 66, y: 0, hp: 1000 });
    g.choices = [key];
    assert(apply(g, SELECT));
    g.attack();
    assert.equal(a.hp, 977);
    if (dye === "rime") assert(a.ice > 0);
    if (dye === "blight") assert(a.stain > 0);
    if (dye === "tide") assert.equal(b.x, a.x);
    if (dye === "volt") assert(b.hp < a.hp);
    if (dye === "quartz") assert.equal(g.shots.length, 6);
    if (dye === "cinder") {
      g.tick = HZ / 2;
      g.attack();
      assert(a.hp < 977);
    }
    assert(!empowered({ [key]: 3 }, key));
    assert(!empowered({ [key]: 1, [catalyst]: 1 }, key));
    assert(empowered({ [key]: 1, [catalyst]: 2 }, key));
    assert(empowered({ [key]: 2, [catalyst]: 1 }, key));
  }
});

test("only the radial part of a sigil shatters existing ice, even where wake hits overlap", () => {
  for (const key of ["meteor_rime", "wake_rime"]) {
    const g = new Rush(9);
    const [frozen, fresh, far] = g.bugs;
    g.bugs = [frozen, fresh, far];
    Object.assign(frozen, { x: 40, y: 0, hp: 100, ice: 1 });
    Object.assign(fresh, { x: 54, y: 0, hp: 100 });
    Object.assign(far, { x: 180, y: 0, hp: 100, ice: 1 });
    g.trail = [{ x: 200, y: 0 }, { x: 0, y: 0 }];
    g.build = { [key]: 1 };
    g.active.add("shatter");
    g.technique(key);
    assert.equal(frozen.hp, 100 - 23 * 2.5);
    assert.equal(fresh.hp, 100 - 23);
    assert.equal(far.hp, key === "wake_rime" ? 100 - 23 : 100);
  }
});

test("a nurse repairing a local insect does not restore its first-hit armor", () => {
  const g = new Rush(47);
  g.bugs = [];
  g.spawn("grove_armored", { x: 90, y: 0 });
  g.spawn("grove_nurse", { x: 130, y: 0 });
  const [armored, nurse] = g.bugs;
  g.hit(armored, 10);
  assert.equal(armored.hp, armored.max - 2.2);
  nurse.timer = 1;
  g.enemies();
  assert.equal(armored.hp, armored.max);
  g.hit(armored, 10);
  assert.equal(armored.hp, armored.max - 10);
});

test("full weapon slots leave room to improve gear and take support abilities", () => {
  const g = new Rush(31);
  for (const skill of arms.slice(0, 5)) {
    g.choices = [skill];
    g.choose(0);
  }
  for (let i = 0; i < 38; i++) {
    g.xp = g.goal;
    g.step();
    assert.equal(new Set(g.choices).size, 3);
    for (const skill of g.choices) {
      assert(g.rank(skill) < 3 && (!weapons.has(skill) || g.rank(skill)));
    }
    assert(apply(g, SELECT));
  }
});

test("boss kills stop the clock for a choice of two new regions, including at the deadline", () => {
  const g = new Rush(7);
  for (const [act, time] of [55, 130, FINAL].entries()) {
    g.tick = time * HZ - 1;
    g.step();
    assert.equal(g.boss.kind, g.route.ruler);
    assert.equal(g.act, act);
    if (act === 2) break;
    g.tick = g.deadlineTick - 1;
    g.boss.hp = 0;
    g.immune = 1;
    g.hp = 4;
    g.step();
    assert(!g.done);
    assert.equal(new Set([...g.visited, ...g.routes.map(r => r.realm)]).size, act + 3);
    assert(!apply(g, REDRAW) && !apply(g, SELECT + 2) && !apply(g, 0));
    const dest = g.routes[act];
    assert(apply(g, SELECT + act));
    assert.equal(g.route, dest);
    assert.equal(g.rerolls, act ? 5 : 3);
    assert.equal(g.hp, act ? 4 : 6);
    assert(!g.choosing && !g.boss && !g.shots.length && !g.hazards.length);
    assert.equal(g.buildings[0].kind, dest.shrine);
    assert.equal(new Set(g.buildings.map(site => site.kind)).size, 3);
  }
});

test("each ruler attacks and all local hosts have a distinct trait pairing", () => {
  assert.equal(new Set(enemies).size, 60);
  assert.equal(new Set(variants.map(v => v.host + v.trait)).size, 36);
  for (const kind of bosses) {
    const g = new Rush(45);
    g.bugs = [];
    g.spawn(kind, { x: 100, y: 0 });
    g.boss.timer = 1;
    for (let i = 0; i < 17; i++) g.enemies();
    assert(g.shots.length || g.hazards.length || g.bugs.length > 1, kind);
  }
});

test("a loop activates a landmark once, two cut along a line and three freeze the interior", () => {
  for (const kind of shrines) {
    const g = new Rush(9);
    g.buildings = [{ x: 40, y: 40, kind, lit: false }];
    g.dash = 1;
    g.hp = 3;
    g.shots = [{ side: "enemy", x: -20, y: 0 }];
    const loop = () => {
      g.trail = [[0, 0], [40, 0], [80, 0], [80, 80], [0, 80], [0, 20]].map(([x, y]) => ({ x, y, time: 0 }));
      g.stitch();
    };
    loop();
    loop();
    assert.equal(g.captured, 1);
    g.network();
    if (kind === "well") assert.equal(g.hp, 5);
    if (kind === "bell") assert.equal(g.shots.length, 0);
    if (kind === "forge") assert.equal(g.forgeUntil, 24);
    if (kind === "gate") assert(!g.dash && g.immune === 4);
    if (kind === "vault") assert(g.rerolls === 4 && g.xp);
    if (kind === "tower") assert(g.bugs.some(b => b.hp <= 0));
  }
  const g = new Rush(9);
  const [edge, center] = g.bugs;
  Object.assign(edge, { x: 0, y: -80, hp: 200 });
  Object.assign(center, { x: 0, y: 0, hp: 200 });
  g.buildings = [
    { x: -120, y: -80, kind: "forge", lit: true }, { x: 120, y: -80, kind: "well", lit: true },
    { x: 0, y: 140, kind: "gate", lit: false },
  ];
  g.network();
  assert.equal(edge.hp, 138);
  assert.equal(center.hp, 200);
  g.buildings[2].lit = true;
  g.tick = 2 * HZ;
  g.network();
  assert(center.ice && center.hp === 158);
});

test("a loose fiber can heal only one leech in a step", () => {
  const g = new Rush(3);
  g.bugs.length = 2;
  g.build = {};
  const leeches = [...g.bugs];
  for (const bug of leeches) Object.assign(bug, { kind: "leech", x: 126, y: 10, hp: 2 });
  g.fibers.push({ x: 128, y: 10, pull: false, gift: false, value: 1 });
  g.step();
  assert.equal(leeches.filter(b => b.hp === b.max).length, 1);
  assert.equal(g.fibers.length, 0);
});

test("plague spreads when the last tick of dye is lethal", () => {
  const g = new Rush(3);
  g.build = { dye: 2, pierce: 1 };
  g.active.add("plague");
  g.bugs.length = 2;
  const [stained, neighbor] = g.bugs;
  Object.assign(stained, { x: 120, y: 0, hp: .1, stain: 1 / HZ });
  Object.assign(neighbor, { x: 144, y: 0 });
  g.step();
  assert.equal(g.kills, 1);
  assert.equal(neighbor.stain, 2);
});

test("lethal hits cannot skip the two unopened cocoons", () => {
  const g = new Rush(12);
  g.visited = ["grove", "kiln", "frost"];
  g.tick = FINAL * HZ - 1;
  g.step();
  const boss = g.boss;
  const strike = () => {
    g.shots.push({ side: "needle", x: boss.x, y: boss.y, vx: 0, vy: 0, left: 1, strength: boss.max * 10,
      hits: 1, hit: new Set() });
    g.step();
  };
  for (const remaining of [2, 1]) {
    strike();
    assert.equal(boss.hp, boss.max * remaining / 3);
    assert(g.ward > g.time);
    strike();
    assert.equal(boss.hp, boss.max * remaining / 3);
    assert(!g.done);
    g.tick = Math.ceil(g.ward * HZ);
  }
  strike();
  assert(g.canFinish && !g.done);
  assert(apply(g, SELECT + 2) && g.won && g.done);
});

function play(seed, move) {
  const game = new Rush(seed);
  const seen = new Set(), phases = new Set();
  let moves = "";
  while (!game.done) {
    let code;
    if (game.routes.length) code = game.canFinish ? SELECT + 2 : SELECT;
    else if (move || game.choices.length) code = pilot(game);
    else code = command(undefined, false);
    assert(apply(game, code));
    moves += String.fromCharCode(48 + code);
    game.bugs.forEach(b => seen.add(b.kind));
    phases.add(game.phase);
    assert(game.bugs.length <= 111 && game.shots.length <= 160 && game.fibers.length <= 180);
    assert(game.mines.length <= 24 && game.marks.length <= 96);
  }
  return { game, moves, seen, phases };
}

test("the same decisions cannot win standing still, a moving build can survive all waves and both wards", () => {
  const seeds = [23331, 46662, 69993];
  for (const seed of seeds) assert.equal(play(seed, false).game.hp, 0);
  const winner = seeds.map(seed => play(seed, true)).find(run => run.game.won);
  assert(winner, "a moving build should be able to finish the run");
  const { game, moves, seen, phases } = winner;
  assert.equal(game.visited.length, 3);
  assert.equal(bosses.filter(b => seen.has(b)).length, 3);
  assert(variants.some(v => seen.has(v.key)));
  assert.deepEqual(phases, new Set([0, 1, 2]));
  assert(game.won && game.time > FINAL + 6 && game.time < LIMIT);
  assert(game.loops > 10 && game.active.size >= 4);
  const tape = { ...readShelf(null), round: { seed: game.seed, moves: moves.slice(0, -1) } };
  const { round } = readShelf(JSON.stringify(tape));
  const copy = new Rush(round.seed);
  for (const letter of round.moves) assert(apply(copy, letter.charCodeAt(0) - 48));
  assert(!copy.done);
  assert(apply(copy, moves.charCodeAt(moves.length - 1) - 48));
  assert(!apply(copy, 0));
  assert.deepEqual(copy, game);
});

test("endless gates collect the boss gift exactly once at either pickup distance", () => {
  for (const route of [0, 1]) for (const x of [0, 50]) {
    const g = new Rush(12);
    g.visited = ["grove", "kiln", "frost"];
    g.tick = FINAL * HZ;
    g.bugs = [];
    g.hp = 3;
    g.spawn("glacier", { x, y: 0 });
    g.boss.hp = 0;
    g.step();
    assert.equal(g.hp, x ? 3 : 4);
    assert(apply(g, SELECT + route));
    assert.equal(g.hp, route ? 4 : 6);
    assert.equal(g.xp, 10);
  }
});

test("finishing on a full XP bar banks the level-cap bonus once", () => {
  const g = new Rush(5);
  g.visited = ["grove", "delta", "ruins"];
  g.tick = FINAL * HZ;
  g.bugs = [];
  g.level = 45;
  g.xp = g.goal - 8;
  g.spawn("bastion", g.player);
  g.boss.hp = 0;
  g.step();
  assert.equal(g.xp, 2);
  assert.equal(g.points, 700);
  assert(apply(g, SELECT + 2));
  assert.equal(g.piece().points, 700);
});

test("the automatic pilot takes ordinary inputs across gates, with bounded, replayable saves", () => {
  const g = new Rush(23331);
  let moves = "", dashed = false;
  const before = new Set();
  while (g.act < 5 || g.tick - g.checkpoint.tick < HZ * 3) {
    const gate = g.checkpoint;
    const code = pilot(g);
    if (code > 128 && code < REDRAW) dashed = true;
    if (g.routes.length) before.add(g.route.realm);
    assert(apply(g, code) && !g.done);
    if (g.checkpoint !== gate) {
      moves = "";
      assert(!g.choosing);
      assert(g.picks.length <= 70);
      assert.equal(g.phase, 0);
      assert.deepEqual(new Rush(g.seed, g.checkpoint), g);
    } else moves += String.fromCharCode(48 + code);
  }
  assert(dashed && g.loops && g.captured && g.active.size && before.size >= 3);
  const gate = g.checkpoint;
  const save = gate => JSON.stringify({ ...readShelf(null), round: { gate, seed: g.seed, moves } });
  const data = save(gate);
  assert(data.length < 2000);
  const armed = { ...gate, hp: 1, build: { needle: 1, [arms[0]]: 1, [arms[1]]: 1 } };
  const reversed = { ...armed, build: { needle: 1, [arms[1]]: 1, [arms[0]]: 1 } };
  assert.notDeepEqual(new Rush(g.seed, reversed).equipped, new Rush(g.seed, armed).equipped);
  assert.notEqual(shelfContent(save(armed)), shelfContent(save(reversed)));
  const { round } = readShelf(data);
  const copy = new Rush(round.seed, round.gate);
  for (const letter of round.moves) assert(apply(copy, letter.charCodeAt(0) - 48));
  assert.deepEqual(copy, g);
  for (const fields of [
    { extra: true }, { route: { ...gate.route, extra: true } },
    { hp: 8, build: { ...gate.build, borrow: 1 } }, { points: Number.MAX_SAFE_INTEGER },
    { tick: -1 }, { hp: 100 }, { build: { needle: 100 } }, { build: { ...gate.build, fake: 1 } },
    { recent: [] }, { route: { ...gate.route, realm: "other" } }, { spools: gate.act + 1 },
  ]) assert.throws(() => readShelf(save({ ...gate, ...fields })));
  const edge = new Rush(g.seed, { ...gate, act: 9, tick: 14150, xp: 0 });
  edge.tick = 15949;
  assert(!edge.done);
  edge.step();
  assert(!edge.done && apply(edge, 0) && edge.rage > 0);
  const later = new Rush(g.seed, { ...gate, act: 99 });
  const briefing = x => (x.deadlineTick - x.encounter) / HZ;
  assert(briefing(later) < briefing(g) && briefing(later) >= 30);
  later.tick = later.encounter - 1;
  later.step();
  assert.equal(later.boss.kind, later.route.ruler);
  assert(later.hazards.every(h => h.delay >= .6));
});

test("each region cycles through six grounds without consuming simulation randomness", () => {
  for (let seed = 0; seed < 6; seed++) {
    const tiles = Array.from({ length: 6 }, (_, i) => terrain(seed, i));
    assert.deepEqual(tiles.sort(), [0, 1, 2, 3, 4, 5]);
  }
});

test("enrage gives time to rally, attrition ends stalemates and oversized saves are rejected", () => {
  const game = new Rush(3);
  game.tick = game.deadlineTick;
  game.bugs = [];
  game.immune = 200;
  game.step();
  assert(!game.done && game.hp === 8 && game.rage > 0);
  for (let i = 0; i < 24 * HZ && !game.done; i++) {
    if (game.choices.length) game.choose(0);
    game.step();
  }
  assert(game.done && !game.won && !game.hp);
  const piece = game.piece();
  const data = { ...readShelf(null), pieces: [piece] };
  assert.deepEqual(readShelf(JSON.stringify(data)).pieces[0], piece);
  for (const invalid of [
    { extra: "unknown" }, { pieces: [{ ...piece, extra: "unknown" }] },
    { round: { seed: 1, moves: "", extra: "unknown" } },
    { pieces: Array(KEEP + 1).fill(piece) }, { pieces: [{ ...piece, yarns: [] }] },
    { pieces: [{ ...piece, picks: [101] }] }, { pieces: [{ ...piece, yarns: [7] }] },
    { round: { seed: 1, moves: "a".repeat(30000) } }, { round: { seed: -1, moves: "" } },
  ]) assert.throws(() => readShelf(JSON.stringify({ ...data, ...invalid })));
});

test("leaving a live round saves once, releases the frame and restores a paused game", async t => {
  const hooks = registerHooks({
    resolve(name, context, next) {
      if (name === "solid-js") return next(name, { ...context, conditions: ["browser", ...context.conditions] });
      if (name === "../lib/loom" || name === "../lib/pilot") return next(name + ".ts", context);
      if (name === "./pairing") {
        const source = "export const currentProfile=()=>true, leavePending=()=>false, profileKey=key=>key";
        return next("data:text/javascript," + encodeURIComponent(source), context);
      }
      return next(name, context);
    },
  });
  t.after(() => hooks.deregister());
  const { createRoot } = await import("solid-js");
  const { createLoom, interruptedRush } = await import("../src/state/loom.ts");
  let clock = 1000, draw, dispose, frame;
  const storage = new Map();
  const progress = "weft.tide";
  let writes = 0, paints = 0;
  let hold = false, commit;
  t.mock.method(navigator.locks, "request", async (key, action) => {
    assert.equal(key, progress);
    if (hold) commit = action;
    else action();
  });
  t.mock.method(performance, "now", () => clock);
  // Keep the movement assertions independent of portals, current and ice.
  t.mock.method(Math, "random", () => 1 / 0x100000000);
  globalThis.requestAnimationFrame = callback => { draw = callback; return 1; };
  globalThis.cancelAnimationFrame = () => { draw = undefined; };
  globalThis.window = { setTimeout };
  globalThis.localStorage = {
    getItem: key => storage.get(key) ?? null,
    removeItem: key => storage.delete(key),
    setItem: (key, value) => {
      if (key === progress) writes++;
      storage.set(key, value);
    },
  };
  t.after(() => {
    delete globalThis.requestAnimationFrame;
    delete globalThis.cancelAnimationFrame;
    delete globalThis.localStorage;
    delete globalThis.window;
  });
  const open = (smooth = false) => createRoot(stop => {
    dispose = stop;
    return createLoom(round => { frame = round; paints++; }, () => 0, () => {}, () => smooth);
  });
  const game = open();
  game.start();
  game.dash();
  for (let i = 0; i < 26; i++) draw(clock += 1000 / 120);
  assert.equal(paints, 6);
  const position = { ...frame.player };
  assert(position.x > 100);
  dispose();
  assert.equal(draw, undefined);
  assert.equal(writes, 1);
  assert.equal(readShelf(storage.get(progress)).round.moves.length, 6);
  frame = null;
  const restored = open();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(frame.player, position);
  assert(!restored.playing());
  restored.start();
  draw(clock += 700);
  assert.equal(draw, undefined);
  assert.equal(writes, 2);
  dispose();
  // AudioContext is unavailable in this environment.
  const silent = open();
  await new Promise(resolve => setTimeout(resolve, 10));
  silent.sound();
  await Promise.resolve();
  assert.equal(readShelf(storage.get(progress)).sound, false);
  assert.equal(silent.saved().sound, false);
  silent.toggle();
  await Promise.resolve();
  for (let i = 0; i < 120; i++) draw(clock += 50);
  assert(frame.level > 1 && !frame.choosing);
  silent.manual();
  await Promise.resolve();
  const y = frame.player.y;
  draw(clock += 50);
  assert.equal(frame.player.y, y);
  silent.toggle();
  await Promise.resolve();
  silent.pause();
  assert.equal(draw, undefined);
  const before = writes;
  const remote = JSON.stringify({ ...readShelf(null), sound: true });
  storage.set(progress, remote);
  silent.replace(remote);
  await Promise.resolve();
  assert.equal(silent.revision(), remote);
  assert.equal(silent.saved().sound, true);
  assert.equal(silent.playing(), false);
  assert.equal(frame.tick, 0);
  assert.equal(writes, before);
  dispose();
  const damaged = JSON.stringify({ ...readShelf(null), round: { seed: 0, moves: "!" } });
  storage.set(progress, damaged);
  const invalid = open();
  assert.equal(storage.get(progress), damaged);
  await new Promise(resolve => setTimeout(resolve, 10));
  assert(invalid.failed());
  assert(await invalid.prepareClose());
  invalid.start();
  draw(clock += 100);
  assert.equal(await invalid.prepareClose(), false);
  assert.equal(storage.get(progress), damaged);
  dispose();
  assert.equal(writes, before);
  for (const hz of [60, 90, 120, 144, 240]) {
    storage.clear();
    const live = open(true);
    live.start();
    draw(clock += 40);
    const first = paints;
    for (let i = 0; i < hz; i++) draw(clock += 1000 / hz);
    assert.equal(paints - first, hz);
    assert.equal(frame.tick, 1 + HZ);
    dispose();
  }
  storage.clear();
  const daily = open();
  daily.mode(true);
  await Promise.resolve();
  const day = daily.daily();
  assert.equal(frame.seed, daySeed(day));
  daily.start();
  await Promise.resolve();
  for (let i = 0; i < 5000; i++) {
    if (!draw) {
      if (frame.done) break;
      daily.choose(0);
    } else draw(clock += 100);
  }
  await Promise.resolve();
  assert(frame.done && daily.saved().daily.points === frame.points);
  const after = writes;
  const best = daily.saved().daily;
  await validateReplays(readShelf(storage.get(progress)));
  for (const invalid of [{ moves: "" }, { moves: best.moves + "!" }, { points: best.points + 1 }]) {
    await assert.rejects(validateReplays({ ...daily.saved(), daily: { ...best, ...invalid } }));
  }
  await assert.rejects(validateReplays({ ...daily.saved(), round: best }));
  daily.watch(best);
  await Promise.resolve();
  daily.faster();
  daily.toggle();
  daily.dash();
  await Promise.resolve();
  assert(!daily.automatic() && daily.fast());
  for (let i = 0; i < 2000 && draw; i++) draw(clock += 100);
  await Promise.resolve();
  assert(!daily.replay() && !daily.failed() && !daily.playing());
  assert.equal(writes, after);
  assert.equal(daily.saved().pieces.length, 1);
  assert.equal(daily.daily(), day);
  daily.mode(false);
  await Promise.resolve();
  daily.watch(best);
  await Promise.resolve();
  daily.watch();
  await Promise.resolve();
  assert.equal(daily.daily(), undefined);
  assert.equal(writes, after);
  const incomingRound = { seed: 42, moves: "0000" };
  const updated = { ...daily.saved(), round: incomingRound };
  const validated = await validateReplays(updated);
  assert.equal(validated.tick, 4);
  daily.replace(JSON.stringify(updated), validated);
  await Promise.resolve();
  assert.equal(daily.snapshot(), validated);
  assert.equal(validated.tick, 4);
  assert.equal(writes, after);
  dispose();

  // Another window can adopt a checkpoint before a pending write obtains the lock.
  storage.clear();
  hold = true;
  const waiting = open();
  waiting.start();
  draw(clock += 100);
  waiting.pause();
  const incoming = JSON.stringify({ ...readShelf(null), sound: true });
  storage.set(progress, incoming);
  commit();
  await Promise.resolve();
  assert(waiting.conflict() && waiting.unsaved());
  assert.equal(await waiting.prepareClose(), false);
  assert.equal(storage.get(progress), incoming);
  dispose();
  const discarded = open();
  discarded.start();
  draw(clock += 100);
  assert.equal(await discarded.prepareClose(), false);
  discarded.discard();
  dispose();
  commit();
  assert.equal(storage.get(progress), incoming);
  assert(!storage.has("weft.interruptedRush"));
  const closing = open();
  closing.start();
  draw(clock += 100);
  dispose();
  storage.delete(progress);
  commit();
  assert.equal(storage.has(progress), false);
  hold = false;
  const stale = open();
  assert(!stale.saved().round);
  dispose();
  storage.clear();
  hold = true;
  const existing = open(), disposeExisting = dispose;
  const interrupted = open();
  interrupted.start();
  draw(clock += 140);
  interrupted.pagehide();
  dispose();
  assert(!storage.has(progress));
  const journal = storage.get("weft.interruptedRush");
  existing.start();
  draw(clock += 230);
  existing.pause();
  commit();
  await Promise.resolve();
  assert(existing.conflict());
  disposeExisting();
  assert(!storage.has(progress));
  assert.equal(storage.get("weft.interruptedRush"), journal);
  hold = false;
  const resumed = open();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert(resumed.saved().round.moves.length > 0);
  assert.equal(readShelf(storage.get(progress)).round.moves, resumed.saved().round.moves);
  assert(!storage.has("weft.interruptedRush"));
  dispose();
  const base = storage.get(progress);
  // A second window can consume a recovery and then explicitly restore the original base.
  const alternate = JSON.stringify({ ...readShelf(base), sound: !readShelf(base).sound });
  storage.set("weft.interruptedRush", JSON.stringify({ base, raw: alternate }));
  hold = true;
  const superseded = open();
  await new Promise(resolve => setTimeout(resolve, 10));
  storage.delete("weft.interruptedRush");
  commit();
  await Promise.resolve();
  assert(superseded.conflict());
  dispose();
  assert.equal(storage.get(progress), base);
  assert(!storage.has("weft.interruptedRush"));
  hold = false;
  assert.equal(interruptedRush(base, JSON.stringify({ base, raw: base })), undefined);
  for (const entry of ["", "broken", JSON.stringify({ base, raw: base, version: 2 })]) {
    storage.set("weft.interruptedRush", entry);
    const unknown = open();
    assert(unknown.badRecovery() && unknown.conflict());
    unknown.pagehide();
    dispose();
    assert.equal(storage.get("weft.interruptedRush"), entry);
    assert.equal(storage.get(progress), base);
  }
  storage.set("weft.interruptedRush", JSON.stringify({ base, raw: damaged }));
  const broken = open();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert(broken.badRecovery() && broken.conflict());
  assert.equal(storage.get(progress), base);
  let reopened = false;
  broken.reload(() => { reopened = true; });
  assert(reopened && !storage.has("weft.interruptedRush"));
  dispose();
  assert.equal(storage.get(progress), base);
});

function square(time = 0) {
  return [[0, 0], [40, 0], [80, 0], [80, 80], [0, 80], [0, 20]].map(([x, y]) => ({ x, y, time }));
}

test("shape recognition follows the long axis, winding and time between closures", () => {
  const points = square();
  const first = pattern(points, 6400, 1, 0);
  assert.equal(first.shape, "quick");
  assert.equal(pattern(points, 6400, 1, 2, first.center).shape, "rings");
  assert.equal(pattern(points, 6400, 1, 6, first.center).shape, "quick");
  const adjacent = points.map(p => ({ x: p.x + 81, y: p.y }));
  assert.equal(pattern(adjacent, 6400, -1, 2, first.center).shape, "eight");
  assert.equal(pattern(adjacent, 6400, 1, 2, first.center).shape, "quick");
  assert.equal(pattern(points, 16000, 1, 0).shape, "wide");
  const diagonal = pattern(points.map(({ x, y }) => ({ x: x * 4 + y, y: x * 4 - y })), 6400, 1, 0);
  assert.equal(diagonal.shape, "slash");
  assert(Math.abs(diagonal.axis - Math.PI / 4) < .1);
});

test("stealing a charge, two traits and a projectile uses the same closing segment", () => {
  const g = new Rush(6);
  g.bugs = [];
  g.buildings = [];
  for (const key of ["dart", "kiln_hunter", "kiln_nurse"]) g.spawn(key, { x: 24, y: 25 });
  g.bugs[0].timer = 1;
  g.fire({ x: 45, y: 42 }, 0, "enemy");
  g.trail = square();
  g.stitch();
  assert(g.charge && g.focus > 0 && g.shots[0].stolen);
  assert.equal(g.shots[0].side, "needle");
  assert.deepEqual(g.fusion, ["hunter", "nurse"]);
  assert.equal(g.fusedUntil, 8);
  const target = g.spawn("shell", { x: 175, y: 0 });
  g.step(0, true);
  assert(!g.charge && target.hp <= 0);
});

test("a graze counts once, a close dash refunds cooldown and leaves gold in the cloth", () => {
  const g = new Rush(5);
  g.bugs = [];
  g.fire({ x: 20, y: 0 }, 0, "enemy");
  g.shots[0].vx = 0;
  g.projectiles();
  g.projectiles();
  assert.equal(g.grazes, 1);
  g.step(0, true);
  assert(g.focus > g.time && g.dash < .5);
  assert.deepEqual(g.yarns, [6]);
});

test("a dash cracks cores, the last core interrupts the ward and hits its owner", () => {
  const g = new Rush(5);
  g.visited = ["kiln", "delta", "grove"];
  g.tick = FINAL * HZ;
  const boss = g.spawn("spindle", { x: 120, y: 0 });
  g.damage(boss, boss.max);
  const before = boss.hp;
  assert.equal(g.cores.length, 3);
  g.player.x = 94;
  g.bossStep({ x: 0, y: 0 }, true);
  assert.equal(g.cores.length, 2);
  assert(g.ward < g.time + 3);
  g.breakCores(() => true);
  assert(!g.ward && boss.stun && boss.hp < before);
});

test("twin rulers share a breakable beam and the exit waits for both", () => {
  const g = new Rush(5);
  g.checkpoint = { act: 9, tick: 7000 };
  g.tick = g.encounter - 1;
  g.step();
  assert(g.beam);
  const [a, b] = g.bugs.filter(b => b.elite);
  Object.assign(a, { x: 0, y: 10 });
  Object.assign(b, { x: 0, y: -10 });
  g.player.x = 42;
  g.bossStep({ x: -42, y: 0 }, true);
  assert(!g.beam && a.stun && b.stun);
  a.hp = 0;
  g.loot();
  assert(!g.routes.length);
  b.hp = 0;
  g.loot();
  assert(g.canFinish);
});

test("relic offers are distinct and change the rules without taking a weapon slot", () => {
  const g = new Rush(29);
  assert.equal(relics.length, 10);
  g.offer(true);
  assert.equal(new Set(g.choices).size, 3);
  assert(g.choices.every(k => relics.includes(k)));
  assert(!apply(g, REDRAW));
  for (const key of ["double", "greed", "gravity", "replica", "reverse", "rewind", "borrow"]) {
    g.choices = [key];
    g.choose(0);
  }
  assert.equal(g.held, 1);
  assert.equal(g.max, 1);
  g.drop({ x: 30, y: 30 }, 3);
  g.loot();
  assert(!g.fibers[0].pull);
  g.trail = square();
  g.stitch();
  assert.equal(g.fibers[0].value, 6);
  assert(g.second.length && g.pulls.length && g.repeats && g.grace);
  g.evade({ ...g.player });
  g.evade({ ...g.player });
  assert.deepEqual(g.player, { x: 0, y: 0 });
  g.grace = g.immune = 0;
  g.history = [{ x: 17, y: 9, time: 0 }];
  g.hurt();
  assert(g.spent && g.hp === 1 && g.player.x === 17);
  g.immune = 0;
  g.hurt();
  assert(g.done);
});

test("all five field challenges expire and permanent threads stay bounded", () => {
  const seen = new Set();
  for (let seed = 1; seed <= 5; seed++) {
    const g = new Rush(seed);
    g.tick = HZ * 17;
    g.incidentStep();
    seen.add(g.incident.kind);
    g.tick += 10 * HZ;
    g.incidentStep();
    assert(!g.incident && !g.bugs.some(b => b.special));
    g.build.enduring = 1;
    for (let i = 0; i < 900; i++) {
      g.player.x += 5;
      g.tick++;
      g.stitch();
    }
    assert(g.trail.length <= 192 && g.trail[0].time < 18 + 10);
  }
  assert.equal(seen.size, 5);
});

test("shelf comparisons ignore retired layouts and metadata order but preserve progress and sound", () => {
  const save = { ...readShelf(null), round: { seed: 4, moves: "00" } };
  const raw = JSON.stringify(save);
  const legacy = JSON.stringify({ sound: false, dock: false, pieces: [], record: 0, round: { moves: "00", seed: 4 } });
  assert.equal(shelfContent(raw), shelfContent(legacy));
  assert.notEqual(shelfContent(raw), shelfContent(JSON.stringify({ ...save, sound: true })));
  assert.notEqual(shelfContent(raw), shelfContent(JSON.stringify({ ...save, round: { seed: 4, moves: "0" } })));
});

test("daily and personal tapes are validated separately from the active run", () => {
  const day = 20816;
  const tape = { day, seed: daySeed(day), points: 42, moves: "A" };
  const shelf = { ...readShelf(null), best: tape, daily: tape, record: 42 };
  assert.deepEqual(readShelf(JSON.stringify(shelf)).daily, tape);
  const missing = JSON.stringify({ ...shelf, best: undefined });
  assert.throws(() => readShelf(missing));
  assert.equal(readShelf(missing, true).record, 42);
  assert.throws(() => readShelf(JSON.stringify({ ...shelf, daily: { ...tape, points: 43 } })));
  for (const fields of [{ day: day + 1 }, { seed: 0 }, { gate: {} }, { points: -1 }]) {
    assert.throws(() => readShelf(JSON.stringify({ ...shelf, daily: { ...tape, ...fields } })));
  }
});

test("a hidden weak spot cannot be stolen during a cocoon", () => {
  const g = new Rush(4);
  g.bugs = [];
  g.buildings = [];
  const boss = g.spawn("phoenix", { x: 80, y: 80 });
  assert(inside(g.weak(boss), square()));
  g.ward = 4;
  g.trail = square();
  g.stitch();
  assert.equal(g.weak(boss), undefined);
  assert(!g.charge && !boss.stun && !g.points);
});

test("a bell leaves captured shots in flight and clears enemy shots outside the loop", () => {
  const g = new Rush(7);
  g.bugs = [];
  g.buildings = [{ x: 20, y: 20, lit: false, kind: "bell" }];
  for (const x of [25, 110]) g.fire({ x, y: 30 }, 0, "enemy");
  g.trail = square();
  g.stitch();
  assert.deepEqual(g.shots.map(s => [s.x, s.side]), [[25, "needle"]]);
});

test("enrage breaks chains and consumes the one lethal rewind before ending the run", () => {
  const g = new Rush(15);
  g.hp = 1;
  g.build.rewind = 1;
  g.chain = 4;
  g.tick = g.deadlineTick + 6 * HZ;
  g.fieldStep(g.player, false);
  assert(g.spent && g.hp === 3 && !g.chain);
  g.tick += 12 * HZ;
  g.fieldStep(g.player, false);
  assert(g.done);
});

test("the oracle owns its delayed image in either twin spawn order", () => {
  for (const order of [["oracle", "siren"], ["siren", "oracle"]]) {
    const g = new Rush(6);
    g.bugs = [];
    g.buildings = [];
    g.checkpoint = { act: 9, tick: 7000 };
    g.tick = g.encounter;
    for (const kind of order) g.spawn(kind, { x: 200, y: 200 });
    g.history = Array.from({ length: 61 }, () => ({ x: 45, y: 45, time: 0 }));
    g.bossStep(g.player, false);
    assert.equal(g.shadow.length, 1);
    g.trail = square(g.time);
    g.stitch();
    assert(!g.shadow.length);
    for (const b of g.bugs) assert.equal(b.stun > 0, b.kind === "oracle");
  }
});

test("catching both the ruler and its core awards one interrupt", () => {
  for (const kind of ["scissors", "widow"]) {
    const g = new Rush(1);
    g.bugs = [];
    g.buildings = [];
    const boss = g.spawn(kind, { x: 65, y: 65 });
    boss.timer = 1;
    g.trail = square();
    g.stitch();
    assert.equal(g.points, 80 + 2 * 18);
    assert.equal(g.marks.filter(m => m.radius === 68).length, 1);
    assert.equal(g.charge, kind === "scissors");
  }
});
