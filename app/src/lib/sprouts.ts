import type { Player } from "./boxes";

// Sampled lattice paths keep crossings unambiguous on every device. Only a
// dot may be visited twice, as the two ends of a loop. Occupied samples
// separate regions even at a tight bend, where pixel hit tests can disagree.
export const width = 65, height = 73, area = width * height;
export const xOf = (p: number) => p % width;
export const yOf = (p: number) => Math.floor(p / width);
export const distance = (a: number, b: number) => (xOf(a) - xOf(b)) ** 2 + (yOf(a) - yOf(b)) ** 2;
const neighbours = Array.from({ length: area }, (_, i) =>
  [i - width, i + 1, i + width, i - 1, i - width - 1, i - width + 1, i + width + 1, i + width - 1]
    .filter(j => j >= 0 && j < area && distance(i, j) <= 2));

// Each unit square can carry only one diagonal. Its top-left sample
// identifies both directions, including a crossing within a single stroke.
export const diagonal = (a: number, b: number) => Math.abs(a - b) === 1 || Math.abs(a - b) === width ? -1 :
  Math.min(a, b) - +(Math.abs(a - b) === width - 1);
export type Sprouts = {
  slot: "sprouts";
  turn: Player;
  dots: number[];
  lives: Uint8Array;
  occupied: Uint8Array;
  diagonals: Uint8Array;
  winner?: Player;
};

export function garden(count: number, turn: Player): Sprouts {
  if (!Number.isInteger(count) || count < 2 || count > 8) throw new Error("Invalid seed count");
  const occupied = new Uint8Array(area), lives = new Uint8Array(area);
  const dots = Array.from({ length: count }, (_, i) => {
    const angle = i * 2 * Math.PI / count - (count === 2 ? 0 : Math.PI / 2);
    const p = Math.round(32 + (count === 2 ? 14 : 18) * Math.cos(angle)) +
      width * Math.round(36 + 21 * Math.sin(angle));
    occupied[p] = 1;
    lives[p] = 3;
    return p;
  });
  return { slot: "sprouts", turn, dots, occupied, lives, diagonals: new Uint8Array(area) };
}

// A legal line has at least one unused interior sample for its new dot.
// In one free region, find either two different live endpoints or two
// distinct exits from a dot with enough lives for a self-loop.
function playable(b: Sprouts) {
  const seen = b.occupied.slice(), queue = new Uint16Array(area);
  for (const a of b.dots) if (b.lives[a]) {
    for (const start of neighbours[a]) {
      if (seen[start] || b.diagonals[diagonal(a, start)]) continue;
      let end = 1;
      queue[0] = start;
      seen[start] = 1;
      for (let i = 0; i < end; i++) {
        const at = queue[i];
        for (const next of neighbours[at]) {
          if (b.diagonals[diagonal(at, next)]) continue;
          if (!seen[next]) {
            queue[end++] = next;
            seen[next] = 1;
          } else if (b.lives[next] && (next !== a || at !== start && b.lives[a] >= 2)) return true;
        }
      }
    }
  }
  return false;
}

// A move is [new dot offset, start, ...interior, end]. The offset is
// relative to the start, so the marker can be slid before committing.
export function connect(b: Sprouts, move: number[]): Sprouts | undefined {
  if (b.winner || move.length < 4 || move.length > area + 2) return;
  const split = move[0], a = move[1], z = move[move.length - 1];
  if (!Number.isInteger(split) || split < 1 || split >= move.length - 2 ||
      !Number.isInteger(a) || !Number.isInteger(z) || !b.lives[a] || !b.lives[z] ||
      a === z && (b.lives[a] < 2 || move.length < 5)) return;
  const occupied = b.occupied.slice(), diagonals = b.diagonals.slice();
  for (let i = 2; i < move.length; i++) {
    const point = move[i];
    if (!neighbours[move[i - 1]].includes(point)) return;
    if (i < move.length - 1 && occupied[point]) return;
    const square = diagonal(move[i - 1], point);
    if (diagonals[square]) return;
    if (square >= 0) diagonals[square] = 1;
    occupied[point] = 1;
  }
  const dot = move[split + 1], lives = b.lives.slice();
  lives[a]--;
  lives[z]--;
  lives[dot] = 1;
  const next: Sprouts = {
    slot: "sprouts", dots: [...b.dots, dot], occupied, diagonals, lives, turn: b.turn === 1 ? 2 : 1,
  };
  if (!playable(next)) next.winner = b.turn;
  return next;
}

// Resample coalesced pointer positions, including both endpoints of fast swipes.
export function extend(line: number[], dest: number) {
  const from = line[line.length - 1];
  const dx = xOf(dest) - xOf(from), dy = yOf(dest) - yOf(from);
  const length = Math.max(Math.abs(dx), Math.abs(dy));
  for (let i = 1; i <= length; i++) {
    line.push(from + Math.round(i * dx / length) + Math.round(i * dy / length) * width);
  }
}

function trace(b: Sprouts, a: number, z: number) {
  // Search all exits at once, except for a loop which must return through
  // a different exit. Never use a direct edge: a new dot needs space.
  const exits = (dot: number, dest: number) => neighbours[dot]
    .filter(p => !b.occupied[p] && !b.diagonals[diagonal(dot, p)])
    .sort((x, y) => distance(x, dest) - distance(y, dest));
  const starts = exits(a, z), ends = exits(z, a);
  if (!starts.length || !ends.length) return;
  const queue = new Uint16Array(area), parent = new Int16Array(area);
  for (const start of a === z ? starts : [a]) {
    parent.fill(-1);
    let end = 0;
    for (const p of a === z ? [start] : starts) queue[end++] = parent[p] = p;
    for (let i = 0; i < end; i++) {
      const at = queue[i];
      if (at !== start && ends.includes(at)) {
        const path = [z, at];
        for (let p = at; p !== parent[p];) path.push(p = parent[p]);
        path.push(a);
        return path.reverse();
      }
      for (const p of neighbours[at]) {
        if (b.occupied[p] || parent[p] >= 0 || b.diagonals[diagonal(at, p)]) continue;
        parent[p] = at;
        queue[end++] = p;
      }
    }
  }
}

export function markLine(b: Sprouts, line: number[]) {
  let middle = 1, best = -Infinity;
  for (let i = 1; i < line.length - 1; i++) {
    let clearance = 100;
    for (const p of b.dots) clearance = Math.min(clearance, distance(p, line[i]));
    const score = clearance - Math.abs(2 * i - line.length + 1) / line.length;
    if (score > best) { best = score; middle = i; }
  }
  return [middle, ...line];
}

export function route(b: Sprouts, a: number, z: number, bend = 0) {
  if (!b.lives[a] || !b.lives[z] || a === z && b.lives[a] < 2) return;
  const local = (x: number, y: number) => Math.round(y) * width + Math.round(x);
  // Try a broad loop or a gently bowed line before routing around obstacles.
  for (let i = 0; i < 4; i++) {
    const line = [a], angle = (i + bend) * Math.PI / 2;
    const radius = i < 2 ? 9 : 6;
    const span = Math.sqrt(distance(a, z));
    const bow = [0, 9, -9, 16][(i + bend) % 4];
    for (let n = 1; n <= 32; n++) {
      const t = n / 32, arc = 2 * Math.PI * t;
      const x = a === z ? xOf(a) + radius * (Math.cos(angle + arc) - Math.cos(angle)) :
        xOf(a) * (1 - t) + xOf(z) * t + 4 * t * (1 - t) * bow * (yOf(z) - yOf(a)) / span;
      const y = a === z ? yOf(a) + radius * (Math.sin(angle + arc) - Math.sin(angle)) :
        yOf(a) * (1 - t) + yOf(z) * t - 4 * t * (1 - t) * bow * (xOf(z) - xOf(a)) / span;
      if (x < 0 || y < 0 || x > width - 1 || y > height - 1) break;
      extend(line, local(x, y));
    }
    if (line.at(-1) !== z) continue;
    const move = markLine(b, line);
    if (connect(b, move)) return move;
  }
  const path = trace(b, a, z);
  if (path) {
    const move = markLine(b, path);
    if (connect(b, move)) return move;
  }
}
