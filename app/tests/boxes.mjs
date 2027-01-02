import assert from "node:assert/strict";
import { test } from "node:test";

import {
  board, compareReplies, opponents, play, readSelection, resumeBoard, serializeBoard, limit, suggest, undo,
} from "../src/lib/boxes.ts";

const sizes = [1, 2, 3, 4, 5, 12, [1, 12], [12, 1], [4, 7], [11, 6]];
const small = { size: 3, first: 1, opponent: "local" };
const double = [0, 1, 3, 5, 7, 8, 4];

test("the lattice has one edge per adjacent pair and four distinct sides per cell", () => {
  for (let w = 1; w <= limit; w++) for (let h = 1; h <= limit; h++) {
    const b = board({ ...small, size: [w, h] });
    assert.equal(b.edges.length, 2 * w * h + w + h);
    const keys = new Set();
    for (const { x, y, vertical, cells, id } of b.edges) {
      assert.equal(keys.size, id);
      assert.ok(x >= 0 && x < w + Number(vertical));
      assert.ok(y >= 0 && y < h + Number(!vertical));
      keys.add([x, y, vertical].join());
      assert.equal(cells.length, [0, vertical ? w : h].includes(vertical ? x : y) ? 1 : 2);
    }
    assert.equal(keys.size, b.edges.length);
    for (let i = 0; i < w * h; i++) assert.equal(b.edges.filter(e => e.cells.includes(i)).length, 4);
  }
});

test("only a fresh edge counts, and the fourth side scores even if the other player drew two sides", () => {
  const b = [0, 3, 4].reduce(play, board(small));
  assert.equal(b.turn, 2);
  for (const id of [-1, 0, 24, null, "1", 1.5, NaN]) assert.equal(play(b, id), b);
  const single = play(b, 7);
  assert.equal(single.turn, 2);
  assert.equal(single.gain, 1);
  assert.equal(single.owners[0], 2);
  assert.equal(b.owners[0], 0);
  const next = play(single, 1);
  assert.equal(next.turn, 1);
  assert.equal(next.gain, 0);
  assert.equal(next.owners[0], 2);
});

test("the shared side claims both squares, grants another turn and undoes as a single move", () => {
  const full = double.reduce(play, board(small));
  assert.equal(full.gain, 2);
  assert.deepEqual(full.owners.slice(0, 2), [1, 1]);
  assert.equal(full.turn, 1);
  const before = undo(full);
  assert.deepEqual(before, double.slice(0, -1).reduce(play, board(small)));
  assert.deepEqual(suggest(before, "normal"), { id: 4, reason: "capture" });
  assert.equal(play(full, 2).turn, 2);
});

test("undo restores the last decision even mid-reply, preserving a computer opening", () => {
  const start = board({ ...small, first: 2, opponent: "normal" });
  const first = play(start, 0);
  assert.equal(undo(first), first);
  const before = double.slice(0, -2).reduce(play, start);
  const reply = double.reduce(play, start);
  assert.equal(reply.turn, 2);
  assert.deepEqual(undo(play(before, 8)), before);
  assert.deepEqual(undo(reply), before);
  assert.deepEqual(undo(play(reply, 2)), before);
});

test("resume replays a drawn game and rejects malformed or impossible saves", () => {
  const moves = [
    33, 13, 27, 16, 19, 29, 32, 22, 11, 34, 36, 26, 1, 5, 4, 39, 17, 37, 28, 23,
    15, 24, 7, 21, 20, 0, 3, 18, 30, 9, 8, 35, 25, 38, 2, 14, 31, 10, 6, 12,
  ];
  const b = moves.reduce(play, board());
  assert.equal(b.owners.filter(v => v === 1).length, 8);
  assert.equal(b.owners.filter(v => v === 2).length, 8);
  assert.equal(suggest(b), undefined);
  assert.deepEqual(resumeBoard(null), board());
  assert.deepEqual(resumeBoard(JSON.stringify({ rules: b.rules, moves })), b);
  assert.throws(() => resumeBoard(JSON.stringify({ rules: b.rules, moves, selected: "boxes" })));
  for (const rules of [null, {}, { ...small, size: 50 }, { ...small, opponent: "bad" }, { ...small, first: 0 }]) {
    assert.throws(() => resumeBoard(JSON.stringify({ rules, moves: [] })));
  }
  for (const size of [null, "3", [], [1], [3, 2, 1], [3.1, 1], [0, 5], [1, limit + 1], [2, "2"]]) {
    assert.throws(() => resumeBoard(JSON.stringify({ rules: { ...small, size }, moves: [] })));
  }
  for (const bad of [moves, [1, 1], null, [2, -1], "0", [false], [1, 24]]) {
    assert.throws(() => resumeBoard(JSON.stringify({ rules: small, moves: bad })));
  }
  assert.throws(() => resumeBoard("{"));
});

test("the game choice is separate and unknown selections cannot overwrite it", () => {
  assert.equal(readSelection(null), "rush");
  for (const slot of ["rush", "boxes", "soccer", "sprouts"]) assert.equal(readSelection(slot), slot);
  for (const raw of ["", "false", "new", "{}"]) assert.throws(() => readSelection(raw));
});

test("all levels play complete games and conserve scores through capture chains", () => {
  for (const size of sizes) for (const opponent of opponents) {
    let b = board({ size, first: 2, opponent });
    while (b.moves.length < b.edges.length) {
      const next = play(b, suggest(b).id);
      assert.equal(next.moves.length, b.moves.length + 1);
      assert.equal(next.owners.filter(Boolean).length, b.owners.filter(Boolean).length + next.gain);
      assert.equal(next.turn === b.turn, next.gain > 0);
      b = next;
    }
    assert.deepEqual(resumeBoard(JSON.stringify({ rules: b.rules, moves: b.moves })), b);
    assert.ok(b.sides.every(v => v === 4));
    assert.equal(suggest(b), undefined);
  }
});

test("expert can decline a capture to win a longer chain, matching exhaustive play", () => {
  const moves = [6, 20, 19, 1, 12, 18, 2, 7, 21, 9, 14, 0, 5, 10, 17, 23, 11];
  const start = moves.reduce(play, board({ ...small, opponent: "expert" }));
  const values = new Map();
  function margin(b) {
    const key = b.lines.map(v => v ? 1 : 0).join("");
    if (values.has(key)) return values.get(key);
    const choices = b.edges.filter(e => !b.lines[e.id]);
    if (!choices.length) return 0;
    const results = choices.map(e => {
      const after = play(b, e.id);
      return after.turn === b.turn ? after.gain + margin(after) : -margin(after);
    });
    const best = Math.max(...results);
    const chosen = suggest(b).id;
    assert.equal(results[choices.findIndex(e => e.id === chosen)], best);
    values.set(key, best);
    return best;
  }
  assert.deepEqual(suggest(start), { id: 13, reason: "endgame" });
  assert.equal(play(start, 16).gain, 1);
  assert.equal(margin(start), 2);
  assert.equal(values.size, 127);
});

test("a default game and its resumed copy save the same computer reply", () => {
  const a = play(board(), 0);
  const b = resumeBoard(JSON.stringify({ moves: a.moves, rules: { ...a.rules, size: [4, 4] } }));
  const reply = game => serializeBoard(play(game, suggest(game).id));
  assert.equal(reply(a), reply(b));
});

test("only deterministic continuations of the same computer turn converge without a choice", () => {
  const moves = [0, 3, 4];
  const start = moves.reduce(play, board({ ...small, opponent: "normal" }));
  const capture = play(start, suggest(start).id);
  const next = play(capture, suggest(capture).id);
  assert.equal(capture.turn, 2);
  assert.equal(next.turn, 1);
  assert.equal(compareReplies(start, next), "read");
  assert.equal(compareReplies(next, capture), "write");
  assert.equal(compareReplies(start, play(start, 1)), "conflict");
  assert.equal(compareReplies(next, undo(next)), "conflict");
  assert.equal(compareReplies(start, play(next, suggest(next).id)), "conflict");
  assert.equal(compareReplies(moves.reduce(play, board(small)), next), "conflict");
  assert.equal(compareReplies(moves.reduce(play, board({ ...small, opponent: "easy" })), next), "conflict");
});

test("simultaneously resumed computer turns agree across clients at every difficulty", () => {
  for (const opponent of ["easy", "normal", "expert"]) {
    let a = board({ ...small, opponent, first: 2 });
    while (a.moves.length < a.lines.length) {
      const b = resumeBoard(JSON.stringify({ rules: a.rules, moves: a.moves }));
      const move = suggest(a);
      assert.deepEqual(suggest(b), move);
      a = play(a, move.id);
    }
  }
});
