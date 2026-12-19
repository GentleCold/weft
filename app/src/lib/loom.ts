// A loom has six crossings per pass. The saved pattern and the player's
// choices are enough to reconstruct a piece without storing any pixels.
export const COLUMNS = 6;
export const ROWS = 8;
export const PICKS = COLUMNS * ROWS;
export const CAPACITY = 12;
export const LIVES = 3;

export type Lane = 0 | 1;
export interface Piece {
  seed: number;
  // 0 is a knot, 1 a diamond and 2 a golden detour.
  stitches: string;
  rush?: true;
}
export interface Round extends Piece {
  lane: Lane;
  // A crossing occurs at 1. Negative values finish the previous pass.
  phase: number;
}
export interface Collection {
  round?: Round;
  record?: number;
  pieces: Piece[];
  sound: boolean;
  manual: boolean;
  dock: boolean;
}

export function castOn(seed: number, rush = false): Round {
  const round: Round = { seed, stitches: "", lane: 0, phase: 0 };
  if (rush) round.rush = true;
  return round;
}

// Start with a free stitch and a switch. Bound long runs on one side.
export function route(seed: number, rush = false): Lane[] {
  const path: Lane[] = [0, 1];
  let n = seed;
  while (path.length < PICKS) {
    n = (Math.imul(n, 1664525) + 1013904223) >>> 0;
    const last = path.at(-1)!;
    // Staying on a clean line is safe. Gold always asks for a deliberate turn.
    if (rush && goldAt(path.length)) {
      path.push(last);
      continue;
    }
    const repeat = path.at(-2) === last && path.at(-3) === last;
    path.push(repeat ? last === 0 ? 1 : 0 : n > 0x7fffffff ? 1 : 0);
  }
  return path;
}

// Gold replaces a knot, so the player can always choose the slower route.
export function goldAt(index: number) {
  const column = index % COLUMNS;
  return index < 3 * COLUMNS ? column === 2 : column === 1 || column === 3;
}

export function boosted(round: Round) {
  return !!round.rush && round.stitches.slice(-2).includes("2");
}

// Derive the whole challenge from the stitch log. A perfect pass with
// every gold thread restores a spool, even across a pause or reload.
export function runScore({ stitches }: Piece) {
  let lives = LIVES, points = 0, streak = 0, gold = 0, perfect = true, refilled = false;
  for (let i = 0; i < stitches.length; i++) {
    const pick = stitches[i];
    if (pick === "0") {
      lives--;
      streak = 0;
    } else {
      const multiplier = Math.min(3, 1 + Math.floor(streak / COLUMNS));
      if (pick === "2") gold++;
      points += (pick === "2" ? 30 : 10) * multiplier;
      streak++;
    }
    if (pick === "0" || (goldAt(i) && pick !== "2")) perfect = false;
    if ((i + 1) % COLUMNS === 0) {
      if (perfect && lives < LIVES) {
        lives++;
        refilled = i === stitches.length - 1;
      }
      perfect = true;
    }
    if (!lives) break;
  }
  return { lives, points, gold, refilled, multiplier: Math.min(3, 1 + Math.floor(streak / COLUMNS)) };
}

export function tally({ stitches }: Piece) {
  let score = 0, streak = 0, best = 0;
  for (const stitch of stitches) {
    if (stitch !== "0") {
      score++;
      best = Math.max(best, ++streak);
    } else streak = 0;
  }
  return { score, streak, best };
}

export function position(round: Round) {
  const at = round.stitches.length;
  const row = Math.min(ROWS - 1, Math.floor((at - (round.phase < 0 ? 1 : 0)) / COLUMNS));
  const passed = at - row * COLUMNS;
  const step = passed + (round.phase < 0 ? round.phase + 1 : round.phase);
  return { row, passed, step };
}

export function finished(round: Round) {
  return round.stitches.length >= PICKS || !!round.rush && runScore(round).lives === 0;
}

export function stitch(round: Round, path: Lane[], lane: Lane): Round {
  if (finished(round)) return round;
  const index = round.stitches.length;
  const pick = lane === path[index] ? "1" : round.rush && goldAt(index) ? "2" : "0";
  return { ...round, stitches: round.stitches + pick, lane, phase: 0 };
}

// A frame is bounded so a suspended WebView cannot play unattended.
// Carry the fractional step across a crossing, even on a slow display.
export function advance(round: Round, path: Lane[], ms: number): Round {
  if (finished(round)) return round;
  const { row } = position(round);
  const pace = round.rush ? (800 - row * 54) * (boosted(round) ? .72 : 1) : 1050 - row * 78;
  const phase = round.phase + Math.min(100, Math.max(0, ms)) / pace;
  if (phase < 1) return { ...round, phase };
  const next = stitch(round, path, round.lane);
  if (!finished(next)) next.phase = phase - (next.stitches.length % COLUMNS === 0 ? 2 : 1);
  return next;
}

export function collect(shelf: Collection, piece: Piece) {
  const { seed, stitches, rush } = piece;
  const next = { ...shelf, round: undefined };
  if (rush) {
    const { points, lives } = runScore(piece);
    next.record = Math.max(points, shelf.record ?? 0);
    if (!lives) return next;
  }
  const finished: Piece = rush ? { seed, stitches, rush } : { seed, stitches };
  return { ...next, pieces: [finished, ...shelf.pieces].slice(0, CAPACITY) };
}

function validPiece(piece: Piece) {
  if (!piece || !Number.isInteger(piece.seed) || piece.seed < 0 || piece.seed > 0xffffffff ||
      typeof piece.stitches !== "string" || piece.stitches.length > PICKS) return false;
  if (piece.rush === undefined) return /^[01]*$/.test(piece.stitches);
  if (piece.rush !== true) return false;
  for (let i = 0; i < piece.stitches.length; i++) {
    const pick = piece.stitches[i];
    if (pick !== "1" && pick !== (goldAt(i) ? "2" : "0")) return false;
  }
  return runScore(piece).lives > 0;
}

export function readCollection(text: string | null): Collection {
  if (text === null) return { pieces: [], manual: false, sound: false, dock: true };
  const saved: Collection = JSON.parse(text);
  const { round, pieces, manual, sound, dock, record } = saved;
  if (typeof manual !== "boolean" || typeof sound !== "boolean" || typeof dock !== "boolean" ||
      record !== undefined && (!Number.isSafeInteger(record) || record < 0) ||
      !Array.isArray(pieces) || pieces.length > CAPACITY ||
      !pieces.every(piece => validPiece(piece) && piece.stitches.length === PICKS) ||
      round !== undefined && (!validPiece(round) || round.stitches.length >= PICKS ||
        round.lane !== 0 && round.lane !== 1 || !Number.isFinite(round.phase) ||
        round.phase < -1 || round.phase >= 1 ||
        round.phase < 0 && (!round.stitches.length || round.stitches.length % COLUMNS !== 0))) {
    throw new Error("Invalid loom collection");
  }
  return saved;
}
