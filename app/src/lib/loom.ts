// One run is a ribbon of 36 sampled openings. Keep the actual spread at
// each crossing, including misses, so a paused game needs no frame history.
export const PICKS = 36;
export const LIVES = 3;
export const KEEP = 24;

export interface Run { seed: number; picks: number[] }
export interface Round extends Run { spread: number; phase: number }
export interface Shelf {
  round?: Round;
  pieces: Run[];
  record: number;
  sound: boolean;
  dock: boolean;
}

export function castOn(seed: number): Round {
  return { seed, picks: [], phase: -.35, spread: 0 };
}

// Teach the end stops and a short stroke. Play four beats, then answer
// with a variation. Each phrase returns to an end stop for a short rest.
export function rhythm(seed: number) {
  const gaps = [100, 0, 100, 50];
  const random = (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 0x100000000 * n);
  };
  let start = 0;
  while (gaps.length < PICKS) {
    const stroke = random(3) * 25 + 25;
    const turn = random(2) ? 100 - start : start;
    const reply = stroke === 50 ? (random(2) ? 75 : 25) : 100 - stroke;
    gaps.push(start, stroke, turn, reply);
    if (random(2)) start = 100 - start;
    gaps.push(start, stroke, 100 - turn, random(2) ? reply : stroke);
    start = 100 - start;
  }
  return gaps;
}

// Briefly ease off between phrases, then accelerate into the answer.
export const beat = (i: number) => i < 4 ? 1100 - i * 20 :
  Math.max(475, 1000 - Math.floor((i - 4) / 8) * 130 - (i - 4) % 8 * 28);
export const tolerance = (i: number) => Math.max(13, 23 - Math.floor(i / 3));
export const perfect = 7;

export function tally(run: Run, gaps = rhythm(run.seed)) {
  let points = 0, lives = LIVES, streak = 0, chain = 0, best = 0, gold = 0;
  let narrow = false;
  let grade: "perfect" | "hit" | "miss" | "repair" | undefined;
  for (const [i, pick] of run.picks.entries()) {
    const error = Math.abs(pick - gaps[i]);
    if (error > tolerance(i)) {
      grade = "miss";
      narrow = pick < gaps[i];
      chain = streak = 0;
      if (!--lives) break;
    } else {
      const exact = error <= perfect;
      grade = exact ? "perfect" : "hit";
      if (exact) gold++;
      chain = exact ? chain + 1 : 0;
      if (exact && chain % 4 === 0 && lives < LIVES) {
        lives++;
        grade = "repair";
      }
      best = Math.max(best, ++streak);
      points += (exact ? 30 : 10) * Math.min(5, 1 + Math.floor((streak - 1) / 4));
    }
  }
  return { grade, lives, points, streak, best, gold, narrow, done: lives === 0 || run.picks.length === PICKS };
}

// Sweep to the crossing first, sample it, then apply the remainder at the
// new tempo. A late paint must not give a player a different result.
export function advance(r: Round, held: boolean, ms: number, gaps: number[]): Round {
  if (ms <= 0 || r.picks.length >= PICKS) return r;
  const i = r.picks.length;
  const left = (1 - r.phase) * beat(i);
  const travel = (from: number, elapsed: number) =>
    Math.max(0, Math.min(100, from + (held ? 1 : -1) * elapsed * .215));
  if (ms < left) return { ...r, spread: travel(r.spread, ms), phase: r.phase + ms / beat(i) };
  const spread = travel(r.spread, left);
  const next = { ...r, spread, picks: [...r.picks, Math.round(spread)], phase: 0 };
  if (tally(next, gaps).done) return next;
  return advance(next, held, ms - left, gaps);
}

export function collect(shelf: Shelf, round: Round) {
  const { seed, picks } = round;
  const record = Math.max(shelf.record, tally(round).points);
  const pieces = [{ seed, picks }, ...shelf.pieces].slice(0, KEEP);
  return { ...shelf, record, pieces, round: undefined };
}

function valid(run: Run, done: boolean) {
  if (!run || !Number.isInteger(run.seed) || run.seed < 0 || run.seed > 0xffffffff ||
      !Array.isArray(run.picks) || run.picks.length > PICKS ||
      !run.picks.every(n => Number.isInteger(n) && n >= 0 && n <= 100)) return false;
  return tally(run).done === done && (!done || !tally({ ...run, picks: run.picks.slice(0, -1) }).done);
}

export function readShelf(raw: string | null): Shelf {
  if (raw === null) return { sound: false, dock: true, pieces: [], record: 0 };
  const shelf: Shelf = JSON.parse(raw);
  const { pieces, round, record, dock, sound } = shelf;
  if (!Array.isArray(pieces) || pieces.length > KEEP || !pieces.every(run => valid(run, true)) ||
      typeof dock !== "boolean" || typeof sound !== "boolean" || !Number.isSafeInteger(record) || record < 0 ||
      round !== undefined && (!valid(round, false) || !Number.isFinite(round.phase) ||
        round.phase < -.35 || round.phase >= 1 || !Number.isFinite(round.spread) ||
        round.spread < 0 || round.spread > 100)) throw new Error("Invalid ribbon");
  return shelf;
}
