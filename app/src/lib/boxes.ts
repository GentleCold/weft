export const sizes = [3, 4, 5] as const;
export const opponents = ["easy", "normal", "expert", "local"] as const;
export type Player = 1 | 2;
export type Rules = { size: typeof sizes[number]; opponent: typeof opponents[number]; first: Player };
export type Edge = { id: number; x: number; y: number; vertical: boolean; cells: number[] };
export type Board = {
  rules: Rules;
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
  const n = rules.size;
  const edges: Edge[] = [];
  for (let y = 0; y <= n; y++) {
    for (let x = 0; x < n; x++) {
      const cells = [];
      if (y) cells.push((y - 1) * n + x);
      if (y < n) cells.push(y * n + x);
      edges.push({ id: edges.length, x, y, vertical: false, cells });
    }
    if (y === n) break;
    for (let x = 0; x <= n; x++) {
      const cells = [];
      if (x) cells.push(y * n + x - 1);
      if (x < n) cells.push(y * n + x);
      edges.push({ id: edges.length, x, y, vertical: true, cells });
    }
  }
  return {
    rules, edges, lines: Array(edges.length).fill(0), owners: Array(n * n).fill(0),
    sides: Array(n * n).fill(0), moves: [], turn: rules.first, gain: 0,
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
  if (raw !== null && raw !== "rush" && raw !== "boxes") throw new Error("Invalid game");
  return raw === "boxes";
}

export function resumeBoard(raw: string | null) {
  if (raw === null) return board();
  if (raw.length > 1024) throw new Error("Invalid board");
  const data = JSON.parse(raw);
  const { rules, moves } = data;
  if (Object.keys(data).length !== 2 || !sizes.includes(rules?.size) || Object.keys(rules).length !== 3 ||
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

// When every move gives something away, estimate the full chain an opponent can collect.
function gift(b: Board, edge: Edge, free: Edge[]) {
  const sides = b.sides.slice();
  const taken = new Set<number>();
  let count = 0;
  let next: Edge | undefined = edge;
  while (next) {
    taken.add(next.id);
    for (const cell of next.cells) if (++sides[cell] === 4) count++;
    next = free.find(e => !taken.has(e.id) && e.cells.some(c => sides[c] === 3));
  }
  return count;
}

export function suggest(b: Board, level = b.rules.opponent) {
  const free = b.edges.filter(e => !b.lines[e.id]);
  if (!free.length) return;
  const gain = (e: Edge) => e.cells.filter(c => b.sides[c] === 3).length;
  const safe = (e: Edge) => e.cells.every(c => b.sides[c] < 2);
  const exact = level === "expert" && free.length <= 13;
  const pick = (edges: Edge[]) => edges[Math.floor(Math.random() * edges.length)];
  function choose() {
    if (exact) return endgame(free, b.owners.length);
    if (level === "easy" && Math.random() < .45) return pick(free);
    const captures = free.filter(gain);
    if (captures.length) return captures.find(e => gain(e) === 2) ?? pick(captures);
    const quiet = free.filter(safe);
    if (quiet.length) return pick(quiet);
    if (level !== "expert") return pick(free);
    const losses = free.map(e => gift(b, e, free));
    const least = Math.min(...losses);
    return pick(free.filter((_, i) => losses[i] === least));
  }
  const edge = choose();
  const reason = gain(edge) ? "capture" : safe(edge) ? "safe" : exact ? "endgame" : "chain";
  return { id: edge.id, reason } as const;
}
