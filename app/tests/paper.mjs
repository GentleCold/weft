import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

import { centre, col, goal, kick, pitch, row, shoot, targets } from "../src/lib/soccer.ts";
import { connect, extend, garden, route, width } from "../src/lib/sprouts.ts";

const imports = registerHooks({
  resolve(name, context, next) {
    return next(name === "./soccer" || name === "./sprouts" ? name + ".ts" : name, context);
  },
});
const { comparePaper, createPaper, hintPaper, playPaper, replayPaper, resumePaper, serializePaper, undoPaper } =
  await import("../src/lib/paper.ts");
imports.deregister();

test("eight directions, rebounds, crossings, and undirected edges", () => {
  const b = pitch(1);
  assert.equal(targets(b).length, 8);
  const first = kick(b, centre - 9);
  assert.equal(first.turn, 2);
  assert.equal(kick(first, centre), undefined);
  assert.equal(targets(b).length, 8);
  const back = kick(kick(first, centre - 8), centre);
  assert.equal(back.turn, 1);
  assert.equal(back.chain, 1);
  assert.equal(targets(back).length, 6);
  assert.equal(kick(back, centre - 9), undefined);
  const across = kick(kick(first, centre + 1), centre - 8);
  assert.equal(across.chain, 0);
  assert.equal(across.turn, 2);
});

test("the boundary rebounds, the open mouth does not and the rim cannot be traversed", () => {
  let b = pitch(1);
  for (let n = 0; n < 4; n++) b = kick(b, b.ball - 1);
  assert.equal(b.turn, 2);
  assert.equal(b.chain, 1);
  assert(!targets(b).includes(b.ball - 1));
  assert(!targets(b).includes(b.ball - 9));
  assert.equal(kick(b, b.ball - 8).turn, 1);
  for (let a = 9; a < 108; a++) {
    for (const z of targets({ ...pitch(1), ball: a })) {
      assert(Math.abs(col(a) - col(z)) <= 1 && Math.abs(row(a) - row(z)) <= 1);
      if (!goal(z)) assert(targets({ ...pitch(1), ball: z }).includes(a));
    }
  }
  const mouth = [49, 40, 31, 22, 13].reduce(kick, pitch(2));
  assert.equal(mouth.chain, 0);
  assert.equal(mouth.turn, 1);
  for (const dest of [3, 4, 5]) assert.equal(kick(mouth, dest).winner, 1);
  assert.equal(kick(mouth, 2), undefined);
  assert.equal(kick(mouth, shoot(mouth, "expert")).winner, 1);
  const own = [49, 40, 31, 22, 13, 4].reduce(kick, pitch(1));
  assert.equal(own.winner, 1);
  assert.equal(own.turn, 2);
  assert.deepEqual(targets(own), []);
  assert.equal(kick(own, 13), undefined);
});

test("the last exit into a corner is a loss and goals at both ends stop the game", () => {
  const corner = [48, 38, 28, 18, 10, 20, 19, 9].reduce(kick, pitch(1));
  assert.equal(corner.winner, 1);
  assert.equal(corner.turn, 2);
  const goal = [67, 76, 85, 94, 103, 112].reduce(kick, pitch(1));
  assert.equal(goal.winner, 2);
  assert.equal(kick(goal, 103), undefined);
});

test("a loop consumes two lives and the inserted point starts with one", () => {
  const initial = garden(3, 1);
  const a = initial.dots[0], move = route(initial, a, a);
  const b = connect(initial, move);
  assert.equal(initial.lives[a], 3);
  assert.equal(b.lives[a], 1);
  assert.equal(b.lives[move[move[0] + 1]], 1);
  assert.equal(route(b, a, a), undefined);
  assert.equal(connect(b, move), undefined);
  assert.equal(connect(initial, [1, a, a + 1, a]), undefined);
});

test("a closed pocket strands two otherwise live dots on opposite sides", () => {
  let b = garden(2, 1);
  const [right, left] = b.dots;
  const centre = (left + right) / 2;
  const top = centre - width * 20;
  function line(split, a, ...points) {
    const trace = [a];
    for (const point of points) extend(trace, point);
    const move = [trace.indexOf(split), ...trace];
    const next = connect(b, move);
    assert(next);
    b = next;
  }
  line(centre, left, right);
  line(top, left, left - 20 * width, right - 20 * width, right);
  const middle = centre - width * 10;
  line(middle, centre, top);
  assert(!b.winner);
  const trapped = middle - 7;
  line(trapped, left, left + 1 - width, left + 1 - width * 10, middle);
  assert.equal(b.winner, 2);
  assert.deepEqual(b.dots.filter(d => b.lives[d]), [right, trapped]);
  assert.equal(route(b, right, trapped), undefined);
});

test("strokes cannot cross, retrace, use a dot as an interior sample or wrap between rows", () => {
  const b = garden(2, 1);
  const [right, left] = b.dots;
  const path = route(b, left, right);
  const next = connect(b, path);
  assert.equal(connect(next, path), undefined);
  assert.equal(connect(next, [1, left, left + 1, left + 2, left + 1, left]), undefined);
  for (const offset of [-1, 0, path.length - 2, 1.5]) {
    assert.equal(connect(b, [offset, ...path.slice(1)]), undefined);
  }
  const edge = left - left % width;
  const wrapped = [left];
  extend(wrapped, edge);
  wrapped.push(edge - 1);
  extend(wrapped, right);
  assert.equal(connect(b, [1, ...wrapped]), undefined);
  assert.equal(connect(b, [1, left, left + 1, left, ...path.slice(2)]), undefined);
});

test("replay is scoped to one game, preserves settings, and rejects malformed or post-game data", () => {
  const start = createPaper("soccer", 0, "expert", 2);
  const edited = playPaper(start, [49]);
  assert.deepEqual(resumePaper("soccer", serializePaper(edited)), edited);
  assert.throws(() => resumePaper("sprouts", serializePaper(edited)));
  for (const bad of [{ level: null }, { level: "unknown" }, { first: 3 }, { seeds: 1 }, { extra: 1 },
    { moves: [[0]] }, { moves: [[49], [58]] }, { moves: [null] }, { moves: [["49"]] }]) {
    assert.throws(() => resumePaper("soccer", JSON.stringify({ ...JSON.parse(serializePaper(start)), ...bad })));
  }
  assert.throws(() => replayPaper("soccer", 0, [49, 40, 31, 22, 13, 4, 12].map(p => [p])));
  for (const n of [1, 9, 2.5, "3"]) assert.throws(() => createPaper("sprouts", n));
});

test("undo returns to the last human decision across a computer rebound chain", () => {
  const b = replayPaper("soccer", 0, [49, 50, 58, 48].map(p => [p]), "normal", 2);
  assert.deepEqual(b.owners, [2, 1, 2, 2]);
  assert.deepEqual(undoPaper(b), replayPaper("soccer", 0, [[49]], "normal", 2));
  assert.deepEqual(undoPaper(undoPaper(b)), undoPaper(b));
});

test("computer matches end with legal, reproducible moves and bounded checkpoint sizes", () => {
  for (const [slot, count] of [["soccer", 0], ["sprouts", 2], ["sprouts", 5], ["sprouts", 8]]) {
    let b = createPaper(slot, count);
    for (let i = 0; !b.winner; i++) {
      const level = ["easy", "normal", "expert"][i % 3];
      const move = hintPaper(b, level);
      assert.deepEqual(hintPaper(b, level), move);
      b = playPaper(b, move);
      assert(b);
      if (count) {
        assert.equal(b.lives.reduce((a, n) => a + n, 0), 3 * count - b.moves.length);
        assert(b.moves.length < 3 * count);
      }
    }
    assert.equal(hintPaper(b), undefined);
    assert.deepEqual(resumePaper(slot, serializePaper(b)), b);
  }
});

test("only a matching chain of computer decisions may advance another device", () => {
  for (const slot of ["soccer", "sprouts"]) {
    const start = createPaper(slot, slot === "soccer" ? 0 : 3, "normal", 2);
    const advanced = playPaper(start, hintPaper(start, "normal"));
    assert.equal(comparePaper(start, advanced), "read");
    assert.equal(comparePaper(advanced, start), "write");
    assert.equal(comparePaper(start, { ...advanced, first: 1 }), "conflict");
    assert.equal(comparePaper(start, { ...advanced, level: "expert" }), "conflict");
    assert.equal(comparePaper(start, playPaper(advanced, hintPaper(advanced))), "conflict");
  }
  const rebound = replayPaper("soccer", 0, [[49], [50], [58]], "normal", 2);
  const other = targets(rebound).find(p => p !== hintPaper(rebound, rebound.level)[0]);
  assert.equal(comparePaper(rebound, playPaper(rebound, [other])), "conflict");
  for (const at of [48, 49, 50, 57, 59, 66, 67, 68]) {
    let b = playPaper(createPaper("soccer"), [at]);
    while (!b.winner) {
      const before = b;
      do { b = playPaper(b, hintPaper(b, b.level)); } while (!b.winner && b.turn === before.turn);
      if (before.turn === 2 && b.moves.length - before.moves.length > 1) {
        assert.equal(comparePaper(b, before), "write");
        assert.equal(comparePaper(before, b), "read");
        return;
      }
    }
  }
  assert.fail("Expected a computer rebound chain");
});

test("pass and play restores either player without inferring computer turns", () => {
  for (const slot of ["soccer", "sprouts"]) {
    const first = createPaper(slot, undefined, "local", 2);
    const second = playPaper(first, hintPaper(first, "normal"));
    const saved = resumePaper(slot, serializePaper(second));
    assert.deepEqual(saved, second);
    assert.equal(saved.turn, 1);
    assert.equal(comparePaper(first, saved), "conflict");
    assert.equal(comparePaper(saved, first), "conflict");
    assert.deepEqual(undoPaper(saved), first);
    assert.equal(undoPaper(first), first);
    const third = playPaper(saved, hintPaper(saved, "easy"));
    assert.deepEqual(undoPaper(third), second);
    assert.equal(comparePaper(saved, resumePaper(slot, serializePaper(second))), "read");
  }
});

test("pass and play preserves a rebound when resuming and undoing a single kick", () => {
  const b = replayPaper("soccer", 0, [[centre - 9], [centre - 8], [centre]], "local");
  assert.equal(b.chain, 1);
  const restored = resumePaper("soccer", serializePaper(playPaper(b, [centre - 10])));
  assert.deepEqual(restored.owners, [1, 2, 1, 1]);
  assert.deepEqual(undoPaper(restored), b);
});
