// One bit per shaft, one lift and one shuttle colour per committed pick.
// Threading runs left to right on screen. A raised end passes over the weft.
export type Game = "cross" | "puzzle" | "free";
export type Page = Game | "shuttle";
export const widths = [24, 36, 48];
export const LIMIT = 72;
export const KEEP = 24;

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

function recipe(shafts: number, threading: string, lifts: number[], stripes: string, picks: string) {
  return { shafts, threading, lifts, stripes, picks };
}
const twill = [3, 6, 12, 9];
const satin = [1, 4, 16, 2, 8];
const diagonal = [7, 14, 28, 56, 49, 35];
const point = "01234321";
const peak = "0123454321";
export const patterns = [
  recipe(4, "0123", [5, 10], "03210300", "44445444"),
  recipe(4, "0123", twill, "0002", "4441"),
  recipe(4, "012321", [3, 6, 12, 9, 12, 6], "000111", "444554"),
  recipe(4, "01233210", twill, "00333300", "44444424"),
  recipe(4, "0213", [5, 10], "0011", "4455"),
  recipe(4, "01232301", [3, 6, 9, 12, 6, 9], "00211011", "444244"),
  recipe(4, "01230321", [1, 2, 4, 8, 4, 2], "41103310", "054501"),
  recipe(4, "01320231", [3, 5, 12, 10], "00044334", "41451114"),
  recipe(5, "01234", satin, "00311", "44442"),
  recipe(5, point, [3, 6, 12, 24, 17, 24, 12, 6], "00012221", "41444414"),
  recipe(5, "01234", [5, 10, 20, 9, 18], "00113", "44415"),
  recipe(5, "0123443210", [3, 6, 12, 24, 17], "0011331100", "44144"),
  recipe(5, "02413241", [7, 14, 28, 25, 19], "31302011", "44454"),
  recipe(5, point, [1, 2, 4, 8, 16, 8, 4, 2], "44022104", "00155110"),
  recipe(5, "0123212343", [5, 10, 20, 10, 5, 9, 18, 9], "0022001133", "41514444"),
  recipe(5, "01324231", [6, 17, 10, 20, 9, 18], "01032301", "455144"),
  recipe(6, "012345", diagonal, "000123", "444554"),
  recipe(6, peak, [...diagonal, 49, 56, 28, 14], "0001233210", "4441144114"),
  recipe(6, "012345543210", diagonal, "003311113300", "441144"),
  recipe(6, "012345", [21, 42], "002244", "444055"),
  recipe(6, "031425", [7, 56, 14, 49], "110033", "4455"),
  recipe(6, peak, [3, 6, 12, 24, 48, 33, 48, 24, 12, 6], "3331100221", "4441544415"),
  recipe(6, "013542", [11, 22, 44, 25, 50, 37], "001302", "414554"),
  recipe(6, "012343210545", [7, 14, 28, 42, 49, 35, 21, 14], "332001100233", "44454414"),
];

export interface Pick { lift: number; yarn: number }
export interface Fabric {
  pattern: number;
  palette: number;
  ends: number;
  warp: number[];
  rows: Pick[];
}
export interface Work extends Fabric {
  game: Game;
  lift: number;
  yarn: number;
  moves: number;
  points: number;
  manual: boolean;
  remaining?: number;
}
export interface Studio {
  page: Page;
  drafts: Partial<Record<Game, Work>>;
  pieces: Work[];
}

export function target(pattern: number, row: number): Pick {
  const { lifts, picks } = patterns[pattern];
  return { lift: lifts[row % lifts.length], yarn: Number(picks[row % picks.length]) };
}

export function startWork(game: Game, pattern: number, palette = pattern % palettes.length, ends = 36): Work {
  const { stripes, lifts } = patterns[pattern];
  const warp = Array.from({ length: ends }, (_, x) => Number(stripes[x % stripes.length]));
  const lift = game === "free" ? lifts[0] : lifts.at(-1)!;
  return { game, pattern, palette, ends, warp, rows: [], lift, yarn: target(pattern, 0).yarn,
    moves: 0, points: 0, manual: false };
}

export function rowLimit(game: Game) {
  return game === "cross" ? 24 : game === "puzzle" ? 12 : LIMIT;
}

export function sample(work: Work): Fabric {
  const rows = Array.from({ length: 24 }, (_, i) => target(work.pattern, i));
  return { ...work, rows };
}

export function shaft(fabric: Fabric, end: number) {
  const { threading } = patterns[fabric.pattern];
  return Number(threading[end % threading.length]);
}

export function raised(lift: number, i: number) {
  return !!(lift & (1 << i));
}

export function crossing(fabric: Fabric, x: number, y: number, back = false) {
  const end = back ? fabric.ends - x - 1 : x;
  const over = raised(fabric.rows[y].lift, shaft(fabric, end)) !== back;
  return { warp: fabric.warp[end], weft: fabric.rows[y].yarn, over };
}

export function swap(lift: number, left: number) {
  return raised(lift, left) === raised(lift, left + 1) ? lift : lift ^ (3 << left);
}

// Each adjacent exchange moves one raised shaft across one boundary. The
// prefix imbalance is the exact number of crossings needed at that boundary.
export function distance(from: number, to: number) {
  let balance = 0, steps = 0;
  while (from || to) {
    balance += (from & 1) - (to & 1);
    steps += Math.abs(balance);
    from >>>= 1;
    to >>>= 1;
  }
  return balance ? Infinity : steps;
}

export function optimal(pattern: number) {
  let count = 0;
  for (let i = 0, lift = patterns[pattern].lifts.at(-1)!; i < rowLimit("puzzle"); i++) {
    const goal = target(pattern, i).lift;
    count += distance(lift, goal);
    lift = goal;
  }
  return count;
}

export function hint(work: Work) {
  const goal = target(work.pattern, work.rows.length).lift;
  const left = distance(work.lift, goal);
  for (let i = 0; i < patterns[work.pattern].shafts - 1; i++) {
    if (distance(swap(work.lift, i), goal) < left) return i;
  }
}

export function stars(work: Work) {
  return work.moves === optimal(work.pattern) ? 3 : work.moves <= optimal(work.pattern) + 2 ? 2 : 1;
}

export function streak(work: Work) {
  let n = 0;
  for (let i = work.rows.length - 1; i >= 0 && work.rows[i].lift === target(work.pattern, i).lift; i--) n++;
  return n;
}

export function beat(work: Work) {
  const next = target(work.pattern, work.rows.length);
  const difficulty = patterns[work.pattern].shafts - 4;
  const start = work.rows.at(-1)?.lift ?? patterns[work.pattern].lifts.at(-1)!;
  return 3400 - difficulty * 400 - work.rows.length * 62 + 650 * distance(start, next.lift);
}

export function weave(work: Work, remaining = 0): Work {
  const { game, rows, pattern, lift } = work;
  const goal = target(pattern, rows.length);
  const match = lift === goal.lift;
  if (rows.length >= rowLimit(game) || game === "puzzle" && !match) return work;
  const combo = game === "cross" && match ? streak(work) + 1 : 0;
  const gold = combo > 0 && combo % 4 === 0;
  const yarn = game === "free" ? work.yarn : gold ? GOLD : goal.yarn;
  const bonus = work.manual ? 0 : Math.round(Math.min(1, Math.max(0, remaining)) * 50);
  const points = work.points + (combo ? 100 + bonus + 10 * Math.min(10, combo - 1) + (gold ? 100 : 0) : 0);
  const next = target(pattern, rows.length + 1);
  const result = { ...work, points, rows: [...rows, { lift, yarn }],
    lift: game === "free" ? next.lift : lift, yarn: next.yarn };
  delete result.remaining;
  return result;
}

export function readStudio(raw: string | null): Studio {
  if (raw === null) return { page: "shuttle", drafts: {}, pieces: [] };
  const saved: Studio = JSON.parse(raw);
  const games: Game[] = ["cross", "puzzle", "free"];
  const int = (n: number, end: number) => Number.isInteger(n) && n >= 0 && n < end;
  const yarn = (n: number) => int(n, GOLD + 1);
  function valid(work: Work, complete: boolean) {
    const { game, pattern, palette, ends, warp, rows, moves, points, manual, remaining } = work;
    if (!games.includes(game) || !int(pattern, patterns.length) || !int(palette, palettes.length) ||
        !widths.includes(ends) || !Array.isArray(warp) || warp.length !== ends || !warp.every(yarn) ||
        !Array.isArray(rows) || !Number.isSafeInteger(moves) || moves < 0 || !int(points, 100000) ||
        remaining !== undefined && (!Number.isFinite(remaining) || remaining < 0 || remaining > 1) ||
        typeof manual !== "boolean" ||
        !yarn(work.yarn) || game === "puzzle" && moves > optimal(pattern) + 4) return false;
    const limit = rowLimit(game), max = 1 << patterns[pattern].shafts;
    const lift = (n: number) => int(n, max) && n > 0 && n < max - 1 &&
      (game === "free" || Number.isFinite(distance(n, patterns[pattern].lifts[0])));
    return lift(work.lift) && rows.length <= limit && (complete ? rows.length > 0 &&
      (game === "free" || rows.length === limit) : rows.length < limit) &&
      rows.every((row, i) => yarn(row.yarn) && lift(row.lift) &&
        (game !== "puzzle" || row.lift === target(pattern, i).lift));
  }
  if (![...games, "shuttle"].includes(saved.page) || !Array.isArray(saved.pieces) || saved.pieces.length > KEEP ||
      !saved.pieces.every(work => valid(work, true)) || !saved.drafts || Array.isArray(saved.drafts) ||
      typeof saved.drafts !== "object" || !games.every(game => {
        const draft = saved.drafts[game];
        return draft === undefined || draft.game === game && valid(draft, false);
      })) throw new Error("Invalid weaving album");
  return saved;
}

// A shaft that never changed sides leaves its ends loose for the entire piece.
export function unbound(fabric: Fabric) {
  const fixed = fabric.rows.reduce((mask, row) => mask & ~(row.lift ^ fabric.rows[0].lift), -1);
  return fabric.warp.filter((_, i) => raised(fixed, shaft(fabric, i))).length;
}

// WIF numbers the warp from the right. Write the actual lift plan so a
// changed pick or an accidental float survives a round trip through a loom.
export function wif(fabric: Fabric) {
  const { rows, ends, palette, warp, pattern } = fabric;
  const colors = palettes[palette];
  const shafts = patterns[pattern].shafts;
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
