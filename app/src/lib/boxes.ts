export const limit = 12;
export const validCount = (n: number) => Number.isInteger(n) && n >= 1 && n <= limit;
export const opponents = ["easy", "normal", "expert", "local"] as const;
export type Player = 1 | 2;
// A square uses its side length, a rectangle uses [columns, rows].
export type Rules = { size: number | [number, number]; opponent: typeof opponents[number]; first: Player };
export type Edge = { id: number; x: number; y: number; vertical: boolean; cells: number[] };
export type Board = {
  rules: Rules;
  cols: number;
  rows: number;
  edges: Edge[];
  lines: number[];
  owners: number[];
  sides: number[];
  moves: number[];
  turn: Player;
  gain: number;
};

export function board(rules: Rules = { size: 4, opponent: "normal", first: 1 }): Board {
  // Interleave rows of horizontal and vertical edges, in keyboard reading order.
  const { size } = rules;
  const [cols, rows] = Array.isArray(size) ? size : [size, size];
  if ((Array.isArray(size) && size.length !== 2) || !validCount(cols) || !validCount(rows)) {
    throw new Error("Invalid dimensions");
  }
  const edges: Edge[] = [];
  for (let y = 0; y <= rows; y++) {
    for (let x = 0; x < cols; x++) {
      const cells = [];
      if (y) cells.push((y - 1) * cols + x);
      if (y < rows) cells.push(y * cols + x);
      edges.push({ id: edges.length, x, y, vertical: false, cells });
    }
    if (y === rows) break;
    for (let x = 0; x <= cols; x++) {
      const cells = [];
      if (x) cells.push(y * cols + x - 1);
      if (x < cols) cells.push(y * cols + x);
      edges.push({ id: edges.length, x, y, vertical: true, cells });
    }
  }
  return {
    rules, cols, rows, edges, lines: Array(edges.length).fill(0), owners: Array(cols * rows).fill(0),
    sides: Array(cols * rows).fill(0), moves: [], turn: rules.first, gain: 0,
  };
}

export function play(b: Board, id: number): Board {
  if (!Number.isInteger(id) || b.lines[id] !== 0) return b;
  const lines = b.lines.slice(), sides = b.sides.slice(), owners = b.owners.slice();
  lines[id] = b.turn;
  let gain = 0;
  for (const cell of b.edges[id].cells) {
    if (++sides[cell] === 4) {
      owners[cell] = b.turn;
      gain++;
    }
  }
  const turn = gain ? b.turn : b.turn === 1 ? 2 : 1;
  return { ...b, lines, sides, owners, turn, gain, moves: [...b.moves, id] };
}

export function undo(b: Board): Board {
  // Against the computer, go back before the last human decision, including any reply chain.
  let at = b.moves.length - 1;
  if (b.rules.opponent !== "local") while (at >= 0 && b.lines[b.moves[at]] === 2) at--;
  return at < 0 ? b : b.moves.slice(0, at).reduce(play, board(b.rules));
}

export function readSelection(raw: string | null) {
  if (raw === null) return "rush";
  if (raw === "rush" || raw === "boxes" || raw === "soccer" || raw === "sprouts") return raw;
  throw new Error("Invalid game");
}

export function serializeBoard({ cols, rows, rules: { first, opponent }, moves }: Board) {
  const size = cols === rows ? cols : [cols, rows];
  return JSON.stringify({ rules: { size, first, opponent }, moves });
}

export function resumeBoard(raw: string | null) {
  if (raw === null) return board();
  if (raw.length > 2048) throw new Error("Invalid board");
  const data = JSON.parse(raw);
  const { rules, moves } = data;
  if (Object.keys(data).length !== 2 || !rules || Object.keys(rules).length !== 3 ||
      !opponents.includes(rules.opponent) ||
      ![1, 2].includes(rules.first) || !Array.isArray(moves)) throw new Error("Invalid board");
  let b = board({ size: rules.size, first: rules.first, opponent: rules.opponent });
  if (moves.length > b.lines.length) throw new Error("Too many moves");
  for (const id of moves) {
    const next = play(b, id);
    if (next === b) throw new Error("Invalid move");
    b = next;
  }
  return b;
}

// With few edges left, the set of remaining lines determines every future score.
// A capture keeps the turn. Otherwise the opponent gets the value of the next position.
function endgame(free: Edge[], cells: number) {
  const masks = new Int32Array(cells);
  free.forEach((edge, i) => { for (const c of edge.cells) masks[c] |= 1 << i; });
  const memo = new Int8Array(1 << free.length).fill(-64);
  memo[0] = 0;
  let best = 0;
  function value(open: number): number {
    if (memo[open] !== -64) return memo[open];
    let score = -64;
    for (let bits = open; bits; bits &= bits - 1) {
      const bit = bits & -bits, i = 31 - Math.clz32(bit);
      const rest = open ^ bit;
      const [a, b] = free[i].cells;
      let gain = masks[a] & rest ? 0 : 1;
      if (b !== undefined && !(masks[b] & rest)) gain++;
      const result = gain ? gain + value(rest) : -value(rest);
      if (result > score) {
        score = result;
        if (open === memo.length - 1) best = i;
      }
    }
    memo[open] = score;
    return score;
  }
  value(memo.length - 1);
  return free[best];
}

// Only visit edges touching a newly three-sided cell. Scanning the whole lattice
// at each link makes long chains expensive on a large board.
function shortestChain(b: Board, free: Edge[]) {
  const links = b.owners.map(() => [] as Edge[]);
  for (const edge of free) for (const c of edge.cells) links[c].push(edge);
  const losses = free.map(edge => {
    const sides = b.sides.slice(), used = b.lines.slice();
    const pending = [edge];
    let count = 0;
    while (pending.length) {
      const line = pending.pop()!;
      if (used[line.id]) continue;
      used[line.id] = 1;
      for (const cell of line.cells) {
        if (++sides[cell] === 4) count++;
        else if (sides[cell] === 3) pending.push(links[cell].find(e => !used[e.id])!);
      }
    }
    return count;
  });
  const least = Math.min(...losses);
  return free.filter((_, i) => losses[i] === least);
}

export function suggest(b: Board, level = b.rules.opponent) {
  const free = b.edges.filter(e => !b.lines[e.id]);
  if (!free.length) return;
  const gain = (e: Edge) => e.cells.filter(c => b.sides[c] === 3).length;
  const safe = (e: Edge) => e.cells.every(c => b.sides[c] < 2);
  const exact = level === "expert" && free.length <= 13;
  // Two clients can resume the same position while the computer is thinking.
  // Break ties from the move history so both produce the same reply chain.
  let seed = b.moves.reduce((n, id) => Math.imul(n ^ (id + 1), 16777619), b.rows * 31 + b.cols);
  function random() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000;
  }
  const pick = (edges: Edge[]) => edges[Math.floor(random() * edges.length)];
  function choose() {
    if (exact) return endgame(free, b.owners.length);
    if (level === "easy" && random() < .45) return pick(free);
    const captures = free.filter(gain);
    if (captures.length) return captures.find(e => gain(e) === 2) ?? pick(captures);
    const quiet = free.filter(safe);
    if (quiet.length) return pick(quiet);
    if (level !== "expert") return pick(free);
    return pick(shortestChain(b, free));
  }
  const edge = choose();
  const reason = gain(edge) ? "capture" : safe(edge) ? "safe" : exact ? "endgame" : "chain";
  return { id: edge.id, reason } as const;
}

// Two copies can be at different points in a chain of computer captures.
// A human move, undo, or changed rule still requires an explicit choice.
export function compareReplies(local: Board, remote: Board) {
  const ahead = local.moves.length > remote.moves.length;
  const longer = ahead ? local : remote;
  let b = ahead ? remote : local;
  if (b.cols !== longer.cols || b.rows !== longer.rows || b.rules.first !== longer.rules.first ||
      b.rules.opponent === "local" || b.rules.opponent !== longer.rules.opponent ||
      b.moves.some((id, i) => id !== longer.moves[i])) return "conflict";
  for (const id of longer.moves.slice(b.moves.length)) {
    if (b.turn !== 2 || suggest(b)?.id !== id) return "conflict";
    b = play(b, id);
  }
  return ahead ? "write" : "read";
}
