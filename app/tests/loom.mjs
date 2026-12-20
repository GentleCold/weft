import assert from "node:assert/strict";
import { test } from "node:test";

import {
  apply, bonds, chargeRange, command, enemies, FINAL, HZ, inside, KEEP, LIMIT, linked, loop, pairs, readShelf, REDRAW,
  Rush, SELECT, skills, unlocks,
} from "../src/lib/loom.ts";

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
  assert.equal(skills.length, 24);
  assert.equal(bonds.length, 24);
  assert.deepEqual(new Set(Object.values(pairs).flat()), new Set(skills));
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

test("three connected loops release a wave, draw distant pickups and weave a gold row", () => {
  const g = new Rush(3);
  g.immune = 10;
  for (let i = 0; i < 10 * HZ && g.loops < 3; i++) {
    if (g.choices.length) g.choose(0);
    g.fibers = [{ x: 500, y: 0, value: 1, pull: false }];
    g.step(g.time * 2.5);
  }
  assert.equal(g.chain, 3);
  assert.equal(g.event, "surge");
  assert(g.fibers[0].pull);
  assert(g.piece().yarns.includes(6));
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

test("the newest boss takes priority if a previous one is still alive", () => {
  const g = new Rush(7);
  for (const [time, name] of [[55, "spindle"], [130, "scissors"], [FINAL, "eclipse"]]) {
    g.tick = time * HZ - 1;
    g.step();
    assert.equal(g.boss.kind, name);
  }
  assert.equal(g.bugs.filter(b => b.elite).length, 3);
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

test("even lethal hits must wait out both final boss wards", () => {
  const g = new Rush(12);
  g.tick = FINAL * HZ - 1;
  g.step();
  const boss = g.bugs.find(b => b.kind === "eclipse");
  const strike = () => {
    g.shots.push({ side: "needle", x: boss.x, y: boss.y, vx: 0, vy: 0, left: 1, strength: boss.max,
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
  assert(g.won);
});

function play(seed, move) {
  const game = new Rush(seed);
  const seen = new Set(), phases = new Set();
  let moves = "";
  while (!game.done) {
    let code;
    if (game.choices.length) {
      const options = game.choices.map((key, index) => ({
        index, weight: (unlocks(game.build, key).length ? 10 : 0) + Number(!!game.rank(key)) +
          (key === "mend" || key === "shield" ? 4 : 0),
      }));
      code = SELECT + options.sort((a, b) => b.weight - a.weight)[0].index;
    } else {
      const t = game.time;
      code = command(move ? t * 2.4 + Math.sin(t * .8) * .25 : undefined, move && game.hp <= 3 && t % 3 < .04);
    }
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
  assert.deepEqual(seen, new Set(enemies));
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

test("a time limit ends the round and malformed or oversized saves are rejected", () => {
  const game = new Rush(3);
  game.tick = LIMIT * HZ - 1;
  game.step();
  assert(game.done && !game.won && game.hp);
  const piece = game.piece();
  const data = { ...readShelf(null), pieces: [piece] };
  assert.deepEqual(readShelf(JSON.stringify(data)).pieces[0], piece);
  for (const invalid of [
    { pieces: Array(KEEP + 1).fill(piece) }, { pieces: [{ ...piece, yarns: [] }] },
    { pieces: [{ ...piece, picks: [101] }] }, { pieces: [{ ...piece, yarns: [7] }] },
    { round: { seed: 1, moves: "a".repeat(9000) } }, { round: { seed: -1, moves: "" } },
  ]) assert.throws(() => readShelf(JSON.stringify({ ...data, ...invalid })));
});

test("leaving a live round saves once, releases the frame and restores a paused game", async t => {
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
  let writes = 0, paints = 0;
  t.mock.method(performance, "now", () => clock);
  globalThis.requestAnimationFrame = callback => { draw = callback; return 1; };
  globalThis.cancelAnimationFrame = () => { draw = undefined; };
  globalThis.window = { setTimeout };
  globalThis.localStorage = {
    getItem: () => saved ?? null,
    setItem: (_, value) => { writes++; saved = value; },
  };
  t.after(() => {
    delete globalThis.requestAnimationFrame;
    delete globalThis.cancelAnimationFrame;
    delete globalThis.localStorage;
    delete globalThis.window;
  });
  const open = () => createRoot(stop => {
    dispose = stop;
    return createLoom(round => { frame = round; paints++; }, () => 0, () => {});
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
  assert.equal(readShelf(saved).round.moves.length, 6);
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
  assert.equal(readShelf(saved).sound, false);
  assert.equal(silent.saved().sound, false);
  const before = writes;
  dispose();
  saved = JSON.stringify({ ...readShelf(null), round: { seed: 0, moves: "!" } });
  const invalid = open();
  invalid.dock();
  assert.equal(writes, before);
  await new Promise(resolve => setTimeout(resolve, 10));
  invalid.dock();
  dispose();
  assert.equal(writes, before);
});
