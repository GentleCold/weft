// A loom has six crossings per pass. The saved pattern and the player's
// choices are enough to reconstruct a piece without storing any pixels.
export const COLUMNS = 6;
export const ROWS = 8;
export const PICKS = COLUMNS * ROWS;
export const CAPACITY = 12;

export type Lane = 0 | 1;
export interface Piece {
  seed: number;
  stitches: string;
}
export interface Round extends Piece {
  lane: Lane;
  // A crossing occurs at 1. Negative values finish the previous pass.
  phase: number;
}
export interface Collection {
  round?: Round;
  pieces: Piece[];
  sound: boolean;
  manual: boolean;
  dock: boolean;
}

export function castOn(seed: number): Round {
  return { seed, stitches: "", lane: 0, phase: 0 };
}

// Start with a free stitch and a switch. Bound long runs on one side.
export function route(seed: number): Lane[] {
  const path: Lane[] = [0, 1];
  let n = seed;
  while (path.length < PICKS) {
    n = (Math.imul(n, 1664525) + 1013904223) >>> 0;
    const last = path.at(-1)!;
    const repeat = path.at(-2) === last && path.at(-3) === last;
    path.push(repeat ? last === 0 ? 1 : 0 : n > 0x7fffffff ? 1 : 0);
  }
  return path;
}

export function tally({ stitches }: Piece) {
  let score = 0, streak = 0, best = 0;
  for (const stitch of stitches) {
    if (stitch === "1") {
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

export function stitch(round: Round, path: Lane[], lane: Lane): Round {
  const stitches = round.stitches + (lane === path[round.stitches.length] ? "1" : "0");
  return { seed: round.seed, stitches, lane, phase: 0 };
}

// A frame is bounded so a suspended WebView cannot play unattended.
// Carry the fractional step across a crossing, even on a slow display.
export function advance(round: Round, path: Lane[], ms: number): Round {
  if (round.stitches.length >= PICKS) return round;
  const { row } = position(round);
  const phase = round.phase + Math.min(100, Math.max(0, ms)) / (1050 - row * 78);
  if (phase < 1) return { ...round, phase };
  const next = stitch(round, path, round.lane);
  if (next.stitches.length < PICKS) next.phase = phase - (next.stitches.length % COLUMNS === 0 ? 2 : 1);
  return next;
}

export function collect(shelf: Collection, piece: Piece) {
  const { seed, stitches } = piece;
  return { ...shelf, round: undefined, pieces: [{ seed, stitches }, ...shelf.pieces].slice(0, CAPACITY) };
}

function validPiece(value: Piece) {
  return value && Number.isInteger(value.seed) && value.seed >= 0 && value.seed <= 0xffffffff &&
    typeof value.stitches === "string" && /^[01]*$/.test(value.stitches);
}

export function readCollection(text: string | null): Collection {
  if (text === null) return { pieces: [], manual: false, sound: false, dock: true };
  const saved: Collection = JSON.parse(text);
  const { round, pieces, manual, sound, dock } = saved;
  if (typeof manual !== "boolean" || typeof sound !== "boolean" || typeof dock !== "boolean" ||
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
