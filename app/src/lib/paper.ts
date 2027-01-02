import type { Player } from "./boxes";
import { kick, pitch, shoot, type Soccer } from "./soccer";
import { area, connect, distance, garden, route, type Sprouts } from "./sprouts";

export type PaperSlot = "soccer" | "sprouts";
export type Level = "easy" | "normal" | "expert";
type Config = { seeds: number; first: Player; level: Level | "local" };
export type Paper = (Soccer | Sprouts) & Config & { moves: number[][]; owners: Player[] };

export const isPaper = (slot: unknown): slot is PaperSlot => slot === "soccer" || slot === "sprouts";

export function createPaper(slot: PaperSlot, seeds = slot === "soccer" ? 0 : 3, level: Paper["level"] = "normal",
  first: Player = 1): Paper {
  if (!isPaper(slot) || slot === "soccer" && seeds !== 0 || !["easy", "normal", "expert", "local"].includes(level) ||
      first !== 1 && first !== 2) throw new Error("Invalid rules");
  return {
    ...(slot === "soccer" ? pitch(first) : garden(seeds, first)),
    first, seeds, level, moves: [], owners: [],
  };
}

export function playPaper(b: Paper, path: number[]): Paper | undefined {
  if (!Array.isArray(path)) return;
  const next = b.slot === "sprouts" ? connect(b, path) : path.length === 1 ? kick(b, path[0]) : undefined;
  if (next) return {
    ...next, first: b.first, level: b.level, seeds: b.seeds,
    moves: [...b.moves, path], owners: [...b.owners, b.turn],
  };
}

export function replayPaper(slot: PaperSlot, seeds: number, moves: number[][],
  level?: Paper["level"], first?: Player) {
  let b = createPaper(slot, seeds, level, first);
  if (!Array.isArray(moves) || moves.length > (slot === "soccer" ? 400 : 3 * seeds - 1)) {
    throw new Error("Invalid history");
  }
  for (const path of moves) {
    const next = playPaper(b, path);
    if (!next) throw new Error("Invalid path");
    b = next;
  }
  return b;
}

export function undoPaper(b: Paper) {
  const at = b.level === "local" ? b.moves.length - 1 : b.owners.lastIndexOf(1);
  return at < 0 ? b : replayPaper(b.slot, b.seeds, b.moves.slice(0, at), b.level, b.first);
}

export function serializePaper({ slot, seeds, level, first, moves }: Paper) {
  return JSON.stringify({ slot, seeds, level, first, moves });
}

export function resumePaper(slot: PaperSlot, raw: string | null) {
  if (raw === null) return createPaper(slot);
  if (raw.length > area * 6) throw new Error("Oversized board");
  const data = JSON.parse(raw);
  if (data?.slot !== slot || Object.keys(data).length !== 5 || !Object.hasOwn(data, "level") ||
      !Object.hasOwn(data, "first") || !Object.hasOwn(data, "seeds")) throw new Error("Invalid board");
  return replayPaper(slot, data.seeds, data.moves, data.level, data.first);
}

// Evaluate a bounded sample of connections in a stable order so two
// clients finishing the same computer turn make the same choice.
function* lines(b: Sprouts, bend: number) {
  const dots = b.dots.filter(p => b.lives[p]);
  const offset = b.dots.length % dots.length;
  dots.push(...dots.splice(0, offset));
  for (let j = 0; j < dots.length; j++) {
    const a = dots[j];
    for (const z of dots.slice(j).sort((x, y) => distance(a, x) - distance(a, y))) {
      const move = route(b, a, z, bend);
      if (move) yield move;
    }
  }
}

export function hintPaper(b: Paper, level: Level = "expert") {
  if (b.winner) return;
  if (b.slot === "soccer") {
    const move = shoot(b, level);
    if (move !== undefined) return [move];
    return;
  }
  let choice: number[] | undefined, best = -Infinity, left = level === "expert" ? 10 : 5;
  for (const move of lines(b, b.dots.length % 4)) {
    if (level === "easy") return move;
    const next = connect(b, move)!;
    if (next.winner) return move;
    const dot = move[move[0] + 1];
    let score = Math.min(...b.dots.map(p => distance(dot, p))) / 10 - move.length * .08;
    if (move[1] !== move.at(-1)) score += 6;
    if (level === "expert" && b.dots.length >= b.seeds * 2) {
      let replies = 0;
      for (const reply of lines(next, 0)) {
        if (connect(next, reply)!.winner) { score -= 1000; break; }
        if (++replies >= 6) break;
      }
      score -= replies;
    }
    if (score > best) { best = score; choice = move; }
    if (!--left) break;
  }
  return choice;
}

// Identical computer turns can finish on different frames across clients.
// Never merge a human move or a different prediction into another game.
export function comparePaper(local: Paper, remote: Paper) {
  const ahead = local.moves.length > remote.moves.length;
  const longer = ahead ? local : remote;
  let b = ahead ? remote : local;
  const same = (a: number[], z: number[]) => a.length === z.length && a.every((v, i) => v === z[i]);
  if (b.slot !== longer.slot || b.seeds !== longer.seeds || b.first !== longer.first || b.level !== longer.level ||
      b.moves.some((move, i) => !same(move, longer.moves[i]))) return "conflict";
  for (const path of longer.moves.slice(b.moves.length)) {
    if (b.level === "local" || b.turn !== 2) return "conflict";
    const reply = hintPaper(b, b.level);
    if (!reply || !same(reply, path)) return "conflict";
    b = playPaper(b, path)!;
  }
  return ahead ? "write" : "read";
}
