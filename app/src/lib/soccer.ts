import type { Player } from "./boxes";

export type Soccer = {
  slot: "soccer";
  ball: number;
  blocked: Uint8Array;
  turn: Player;
  winner?: Player;
  chain: number;
};

// Pitch rows 1–11 sit between two one-cell-deep goals. Bits run
// clockwise from north. The opposite direction is four bits away.
export const directions = [-9, -8, 1, 10, 9, 8, -1, -10];
export const centre = 58;
export const col = (point: number) => point % 9;
export const row = (point: number) => Math.floor(point / 9);
export const goal = (point: number) => row(point) === 0 || row(point) === 12;

function wall(a: number, b: number) {
  const x = col(a), y = row(a);
  if (b < 0 || b >= 117 || Math.abs(x - col(b)) > 1 || goal(a)) return true;
  if (goal(b)) return Math.abs(col(b) - 4) > 1 || x !== 4 && col(b) !== 4;
  if (x === col(b)) return x === 0 || x === 8;
  return y === row(b) && (y === 1 || y === 11) && x !== 4 && col(b) !== 4;
}

const boundary = Uint8Array.from({ length: 117 }, (_, a) =>
  directions.reduce((mask, step, i) => wall(a, a + step) ? mask | (1 << i) : mask, 0));

export function pitch(turn: Player): Soccer {
  return { slot: "soccer", turn, ball: centre, blocked: boundary.slice(), chain: 0 };
}

export function targets(b: Soccer) {
  if (b.winner) return [];
  return directions.flatMap((offset, i) => b.blocked[b.ball] & (1 << i) ? [] : [b.ball + offset]);
}

export function kick(b: Soccer, destination: number): Soccer | undefined {
  if (b.winner || !Number.isInteger(destination)) return;
  const i = directions.indexOf(destination - b.ball);
  if (i < 0 || b.blocked[b.ball] & (1 << i)) return;
  const blocked = b.blocked.slice();
  const bounce = !!blocked[destination];
  blocked[b.ball] |= 1 << i;
  blocked[destination] |= 1 << (i ^ 4);
  const other = b.turn === 1 ? 2 : 1;
  const winner = goal(destination) ? row(destination) === 0 ? 1 : 2 : blocked[destination] === 255 ? other : undefined;
  return {
    slot: "soccer", ball: destination, blocked, winner, turn: bounce ? b.turn : other,
    chain: !winner && bounce ? b.chain + 1 : 0,
  };
}

// Search by player changes as well as steps. A long rebound can be worth
// following all the way to goal, even at a shallow handoff depth.
export function shoot(start: Soccer, level: "easy" | "normal" | "expert") {
  const expert = level === "expert";
  let budget = expert ? 9500 : 1400;
  const advance = (b: Soccer) => {
    const y = row(b.ball), x = Math.abs(col(b.ball) - 4);
    return ((start.turn === 1 ? 6 - y : y - 6) * 14 - x * ((y < 6) === (start.turn === 1) ? 3 : -3)) +
      (b.turn === start.turn ? 5 : -5);
  };
  function search(b: Soccer, depth: number, steps: number, low: number, high: number): number {
    if (b.winner) return (b.winner === start.turn ? 1 : -1) * (1000 + steps);
    if (!steps || !depth || --budget < 0) return advance(b);
    const max = b.turn === start.turn;
    let score = max ? -Infinity : Infinity;
    for (const at of ordered(b)) {
      const next = kick(b, at)!;
      const value = search(next, depth - +(next.turn !== b.turn), steps - 1, low, high);
      score = max ? Math.max(score, value) : Math.min(score, value);
      if (max) low = Math.max(low, score);
      else high = Math.min(high, score);
      if (high <= low) break;
    }
    return score;
  }
  const ordered = (b: Soccer) => targets(b).sort((a, c) =>
    (row(a) - row(c)) * (b.turn === 1 ? 1 : -1) || Math.abs(col(a) - 4) - Math.abs(col(c) - 4));
  let best = -Infinity, move: number | undefined;
  const options = ordered(start);
  const limit = Math.floor(budget / options.length);
  for (const at of options) {
    budget = limit;
    const next = kick(start, at)!;
    const score = level === "easy" && !next.winner
      ? advance(next) + (at * 73 + start.ball * 13) % 41
      : search(next, expert ? 4 : 2, expert ? 12 : 6, -Infinity, Infinity);
    if (score > best) { best = score; move = at; }
  }
  return move;
}
