import type { Piece } from "./loom";

interface Run { seed: number; picks: number[] }

export const palettes = [
  ["#20365a", "#e6ad52", "#bf563a", "#437879", "#fff1cd", "#668fac"],
  ["#184e48", "#89ad85", "#d79d4a", "#a6432f", "#efe5b7", "#345647"],
  ["#95392c", "#db7754", "#462e43", "#efa855", "#ffe4bf", "#985043"],
  ["#1f2850", "#484d87", "#ac91c1", "#689ab4", "#f2d9b7", "#303a68"],
  ["#382b29", "#996045", "#ca965b", "#72836b", "#f4e1ba", "#543d34"],
  ["#34566a", "#86abae", "#396f86", "#ceb997", "#edf3e7", "#254358"],
  ["#8f3d55", "#c67378", "#624262", "#df9e85", "#ffe6cd", "#693649"],
  ["#2a2b2f", "#717272", "#a5a39d", "#be543c", "#f4f2e9", "#414550"],
  ["#173959", "#256d88", "#49a59c", "#b86a39", "#fbe8b9", "#395b74"],
  ["#713a39", "#a87235", "#4b694e", "#db903f", "#fff2c8", "#80492e"],
  ["#303656", "#604876", "#a05976", "#d88368", "#f9d8bd", "#493650"],
  ["#284839", "#3d7772", "#84a269", "#ad8064", "#fff2d8", "#214841"],
].map(colors => [...colors, "#e6ac37"]);
export const GOLD = 6;

export interface Pick { lift: number; yarn: number }
export interface Fabric {
  shafts: number;
  threading: string;
  palette: number;
  ends: number;
  warp: number[];
  rows: Pick[];
}

// The old rhythm album is read-only. Reconstruct its lift plans
// without replacing the user's stored pieces or resuming retired rounds.
const PICKS = 36;
export const perfect = 7;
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

export function ribbons(raw: string | null) {
  if (!raw) return [];
  const { round, pieces } = JSON.parse(raw);
  if (!Array.isArray(pieces) || pieces.length > 24) throw new Error("Invalid ribbons");
  const runs: Run[] = round?.picks?.length ? [round, ...pieces] : pieces;
  return runs.map(run => {
    if (!Number.isSafeInteger(run.seed) || run.seed < 0 || run.seed > 0xffffffff ||
        !Array.isArray(run.picks) || !run.picks.length || run.picks.length > PICKS ||
        !run.picks.every(n => Number.isInteger(n) && n >= 0 && n <= 100)) throw new Error("Invalid ribbon");
    return weave(run, rhythm(run.seed), perfect);
  });
}

export function weaveRush(piece: Piece): Fabric {
  return liftPlan(piece, piece.yarns, piece.motifs);
}

export function weave(run: Run, gaps: number[], perfect: number): Fabric {
  return liftPlan(run, run.picks.map((pick, i) => Math.abs(pick - gaps[i]) <= perfect ? GOLD : 4));
}

// Each sampled opening lifts a wider group of ends. Mirror the
// threading and bind each pick with its complement on the return pass.
function liftPlan(run: Run, yarns: number[], motifs?: number[]): Fabric {
  const palette = run.seed % palettes.length;
  const threading = "01234567654321";
  const warp = Array.from({ length: 42 }, (_, i) => [0, 0, 3, 1, 1, 2, 5, 0][Number(threading[i % 14])]);
  const rows: Pick[] = [];
  const pair = (lift: number, yarn: number, back: number) => {
    rows.push({ lift, yarn }, { lift: 255 ^ lift, yarn: back });
  };
  const crests = [0x99, 0x5a, 0x3c, 0x69, 0x33, 0x56, 0x81, 0x66, 0x24, 0x18, 0x42, 0xa5];
  for (const [i, pick] of run.picks.entries()) {
    const lift = (1 << (1 + Math.round(pick * .06))) - 1;
    const motif = motifs?.[i] ?? 0;
    const yarn = yarns[i], back = i % 2 ? 2 : 5;
    if (motif >= 10) {
      const mask = crests[(motif - 10) % crests.length];
      if (motif >= 22) pair(0x55, GOLD, 0);
      pair(mask, yarn, 0);
      pair((mask << 1 & 255) | mask >> 7, 4, back);
      pair(mask, yarn, 0);
      if (motif >= 22) pair(0xaa, GOLD, 0);
    } else if (motif === 1) {
      for (const band of [0x18, 0x24, 0x42, 0x24, 0x18]) pair(band, yarn, back);
    } else if (motif === 2) {
      pair(0x99, yarn, back);
      pair(0x66, yarn, back);
    } else {
      pair(lift, yarn, back);
      if (motif === 3) pair(255 ^ lift, yarn, back);
    }
  }
  return { shafts: 8, threading, ends: warp.length, palette, warp, rows };
}

function shaft(fabric: Fabric, end: number) {
  return Number(fabric.threading[end % fabric.threading.length]);
}

export function raised(lift: number, i: number) {
  return !!(lift & (1 << i));
}

export function crossing(fabric: Fabric, x: number, y: number, back = false) {
  const end = back ? fabric.ends - x - 1 : x;
  const over = raised(fabric.rows[y].lift, shaft(fabric, end)) !== back;
  return { warp: fabric.warp[end], weft: fabric.rows[y].yarn, over };
}

// A shaft that never changed sides leaves its ends loose for the entire piece.
export function unbound(fabric: Fabric) {
  const fixed = fabric.rows.reduce((mask, row) => mask & ~(row.lift ^ fabric.rows[0].lift), -1);
  return fabric.warp.filter((_, i) => raised(fixed, shaft(fabric, i))).length;
}

// WIF numbers the warp from the right. Write the actual lift plan so a
// changed pick or an accidental float survives a round trip through a loom.
export function wif(fabric: Fabric) {
  const { rows, ends, palette, warp, shafts } = fabric;
  const colors = palettes[palette];
  if (!rows.length) throw new Error("No lifts to export");
  const sections = {
    "COLOR PALETTE": ["Range=0,255", "Entries=" + colors.length],
    "COLOR TABLE": colors.map((hex, i) => (i + 1) + "=" +
      [1, 3, 5].map(x => parseInt(hex.slice(x, x + 2), 16)).join(",")),
    WEAVING: ["Shafts=" + shafts, "Treadles=0", "Rising Shed=true"],
    WARP: ["Threads=" + ends, "Color=" + (warp.at(-1)! + 1), "Units=centimeters", "Spacing=" + (3.6 / ends).toFixed(4)],
    WEFT: ["Threads=" + rows.length, "Color=" + (rows[0].yarn + 1), "Units=centimeters", "Spacing=0.1"],
    "WARP COLORS": [...warp].reverse().map((n, i) => (i + 1) + "=" + (n + 1)),
    "WEFT COLORS": rows.map((row, i) => (i + 1) + "=" + (row.yarn + 1)),
    THREADING: warp.map((_, i) => (i + 1) + "=" + (shaft(fabric, ends - i - 1) + 1)),
    LIFTPLAN: rows.map(({ lift }, i) => {
      const up = Array.from({ length: shafts }, (_, j) => j + 1).filter(j => raised(lift, j - 1));
      return (i + 1) + "=" + up.join(",");
    }),
  };
  return ["[WIF]", "Version=1.1", "Date=April 20, 1997", "Developers=wif@mhsoft.com", "Source Program=Weft",
    "", "[CONTENTS]", ...Object.keys(sections).map(name => name + "=true"),
    ...Object.entries(sections).flatMap(([name, lines]) => ["", "[" + name + "]", ...lines]), ""].join("\r\n");
}

// Read earlier collections without mutating them or resuming retired games.
export interface Landscape { seed: number; stitches: string }
export interface Textile { fabric: Fabric; pattern: number }

const threadings = [
  "0123", "0123", "012321", "01233210", "0213", "01232301", "01230321", "01320231",
  "01234", "01234321", "01234", "0123443210", "02413241", "01234321", "0123212343", "01324231",
  "012345", "0123454321", "012345543210", "012345", "031425", "0123454321", "013542", "012343210545",
];

export function landscapes(raw: string | null): Landscape[] {
  if (!raw) return [];
  const { round, pieces } = JSON.parse(raw);
  const results = round?.stitches ? [round, ...pieces] : pieces;
  if (!Array.isArray(results) || results.length > 13 || !results.every(({ seed, stitches }) =>
    Number.isInteger(seed) && seed >= 0 && seed <= 0xffffffff &&
    typeof stitches === "string" && /^[012]{1,48}$/.test(stitches))) throw new Error("Invalid landscape");
  return results;
}

export function textiles(raw: string | null): Textile[] {
  if (!raw) return [];
  const { pieces, drafts } = JSON.parse(raw);
  const loose = Object.values<{ rows: unknown[] }>(drafts).filter(w => w.rows.length);
  const validColor = (x: number) => Number.isInteger(x) && x >= 0 && x <= GOLD;
  if (!Array.isArray(pieces) || pieces.length > 24 || loose.length > 3) throw new Error("Invalid album");
  return [...loose, ...pieces].map(({ pattern, palette, ends, warp, rows }) => {
    const threading = threadings[pattern];
    if (!Number.isInteger(pattern) || !threading || !Number.isInteger(palette) || !palettes[palette] ||
        ![24, 36, 48].includes(ends) || !Array.isArray(warp) || warp.length !== ends || !warp.every(validColor) ||
        !Array.isArray(rows) || !rows.length || rows.length > 72) throw new Error("Invalid textile");
    const shafts = new Set(threading).size;
    if (!rows.every(row => validColor(row.yarn) && Number.isInteger(row.lift) && row.lift > 0 &&
      row.lift < (1 << shafts) - 1)) throw new Error("Invalid pick");
    return { pattern, fabric: { shafts, threading, palette, ends, warp, rows } };
  });
}
