// A thread keeps its pattern number through moves and changes of engine.
// The short side of a tile can be 18 px. Use broad ribbons, solid dye
// and open counters so the pattern reads at that size.
type Motif = readonly [warp: string, weft: string];

const dyes = [
  ["#fff3df", "#394774", "#c35c38"],
  ["#e7f3f0", "#21595b", "#cb7a39"],
  ["#f5eaf2", "#674570", "#c3585d"],
  ["#e9effb", "#3c5084", "#398380"],
  ["#f8ecd9", "#794537", "#bb802a"],
  ["#f0edfc", "#4a4379", "#9672b4"],
  ["#fbede6", "#8e403b", "#476a89"],
  ["#eef1df", "#355949", "#b07a32"],
] as const;

// Each motif has two strokes, with the upper thread interrupting the lower
// at the crossing. Four orientations give the existing 64 thread slots.
const stitches: Motif[] = [
  ["M7 3V21M17 3V21", "M3 8H12M12 16H21"],
  ["M4 18V10A6 6 0 0 1 10 4H14", "M20 6V14A6 6 0 0 1 14 20H10"],
  ["M3 13L13 3M11 21L21 11", "M5 19L19 5"],
  ["M3 4Q12 4 12 12T21 20", "M3 20Q12 20 12 12T21 4"],
  ["M4 17V9Q4 4 9 4H15", "M20 7V15Q20 20 15 20H9M11 12H13"],
  ["M4 5V12A8 8 0 0 0 20 12V5", "M12 3V11"],
  ["M3 12Q12 -3 21 12Q12 27 3 12Z", "M12 11.8V12.2"],
  ["M4 4Q12 4 12 12Q4 12 4 4M20 20Q12 20 12 12Q20 12 20 20", "M4 20Q4 12 12 12T20 4"],
  ["M3 14Q3 4 13 4H18", "M6 20H11Q21 20 21 10M10 14L14 10"],
  ["M3 7Q7 0 12 7T21 7", "M3 17Q7 10 12 17T21 17"],
  ["M3 12L12 3L21 12L12 21Z", "M4 15L20 9"],
  ["M12 21V13Q12 4 4 4Q4 13 12 13", "M12 14Q20 14 20 6Q12 6 12 14"],
  ["M4 19V11A8 8 0 0 1 20 11V19", "M12 21V12"],
  ["M4 4Q12 4 12 12Q12 20 20 20", "M4 12Q4 20 12 20M12 4Q20 4 20 12"],
  ["M3 12C3 1 21 1 21 12Q21 20 12 20", "M4 20L13 11"],
  ["M4 4H12Q20 4 20 12", "M20 20H12Q4 20 4 12"],
];

export type Pattern = {
  cloth: string;
  warp: string;
  weft: string;
  paths: Motif;
  angle?: number;
};

export const PATTERNS: Pattern[] = Array.from({ length: 64 }, (_, index) => {
  const turn = Math.floor(index / stitches.length);
  const [cloth, warp, weft] = dyes[(index * 3 + Math.floor(index / 8) + turn) % dyes.length];
  return { cloth, warp, weft, paths: stitches[index % stitches.length], angle: turn * 90 };
});

export const AUTHOR: Pattern = {
  cloth: "#faece0", warp: "#38416a", weft: "#c45632",
  paths: ["M5 7L10 12L5 17M19 7L14 12L19 17", "M12 5V19"],
};

// A project shows a length of finished fabric, with a folded hem.
// Repeat a simple weave so it reads differently from a thread's single
// motif. The random project ID keeps the choice stable.
const fabrics: Motif[] = [
  ["M6 4H10V19H6ZM17 4H21V19H17Z", "M2 7H25V10H2ZM2 14H25V17H2Z"],
  ["M3 6 8 9 13 6 18 9 23 6V9L18 12 13 9 8 12 3 9Z", "M3 12 8 15 13 12 18 15 23 12V15L18 18 13 15 8 18 3 15Z"],
  ["M2 12 7 7 12 12 7 17ZM15 12 20 7 25 12 20 17Z", "M10 6H17L13.5 10ZM10 18H17L13.5 14Z"],
  ["M3 5H8V10H3ZM13 5H18V10H13ZM8 10H13V15H8ZM18 10H23V15H18Z", "M3 15H8V19H3ZM13 15H18V19H13ZM8 5H13V10H8Z"],
  ["M3 15 10 5H14L4 19H3ZM13 19 23 5H24V9L17 19Z", "M8 19 18 5H21L11 19Z"],
  ["M2 6H25V9H2ZM2 15H25V18H2Z", "M4 12 7 10 10 12 7 14ZM11 12 14 10 17 12 14 14ZM18 12 21 10 24 12 21 14Z"],
  ["M4 5H8V19H4ZM12 5H16V19H12ZM20 5H23V19H20Z", "M2 8H10V12H2ZM10 12H18V16H10ZM18 8H25V12H18Z"],
  ["M3 7Q8 3 13 7T24 7V10Q19 14 13 10T3 10Z", "M3 14Q8 10 13 14T24 14V17Q19 21 13 17T3 17Z"],
];

export function fabric(id: string): Pattern {
  let seed = 0;
  for (let i = 0; i < id.length; i++) seed = (Math.imul(seed, 31) + id.charCodeAt(i)) >>> 0;
  const [cloth, warp, weft] = dyes[seed % dyes.length];
  return { cloth, warp, weft, paths: fabrics[Math.floor(seed / dyes.length) % fabrics.length] };
}
