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

// Filled bands on a 24-unit grid keep their counters open at sidebar size.
// Adjacent threads change both motif and dye. Every pair occurs once.
const stitches: Motif[] = [
  // Two ribbons turning over the same fold.
  ["M1 9H6C11 9 10 2 17 2H23V5Q23 8 20 8H18C13 8 14 15 7 15H1Z",
    "M1 19Q1 16 4 16H7C14 16 13 9 18 9H23V15H18C13 15 14 22 7 22H1Z"],
  // Four folded petals with an open centre.
  ["M11 11Q2 11 2 2Q11 2 11 11ZM13 13Q22 13 22 22Q13 22 13 13Z",
    "M13 11Q13 2 22 2Q22 11 13 11ZM11 13Q11 22 2 22Q2 13 11 13Z"],
  // A basket weave with alternating crossings.
  ["M5 1H11V12H5ZM5 20H11V23H8Q5 23 5 20ZM13 1H16Q19 1 19 4H13ZM13 12H19V23H13Z",
    "M1 5H4V11H1ZM12 5H23V8Q23 11 20 11H12ZM1 13H12V19H4Q1 19 1 16ZM20 13H23V19H20Z"],
  // Pinwheel. Each turn leaves space for the next band.
  ["M4 10Q4 1 14 1V10ZM20 14Q20 23 10 23V14Z",
    "M16 4Q23 4 23 12H16ZM8 20Q1 20 1 12H8Z"],
  // Herringbone.
  ["M1 3Q6 2 11 7V13L2 9Q1 8 1 6ZM1 12 11 16V22L4 19Q1 18 1 15Z",
    "M23 3Q18 2 13 7V13L22 9Q23 8 23 6ZM23 12 13 16V22L20 19Q23 18 23 15Z"],
  // Interlocking bent strips.
  ["M2 12V7Q2 2 7 2H17V5Q17 8 14 8H8V12Q8 15 5 15H2Z",
    "M22 12V17Q22 22 17 22H7V19Q7 16 10 16H16V12Q16 9 19 9H22Z"],
  // Twill.
  ["M1 14V7Q1 3 5 3H9L4 14ZM15 21 20 10H23V17Q23 21 19 21Z",
    "M3 21 11 5Q12 3 15 3H21L13 19Q12 21 9 21Z"],
  // A strand wrapped around a spool.
  ["M2 7Q2 2 7 2H17Q22 2 22 7H16Q12 7 10 10H2ZM22 17Q22 22 17 22H7Q2 22 2 17H8Q12 17 14 14H22Z",
    "M2 12H9Q11 12 13 10Q14 9 17 9H22V12H15Q13 12 11 14Q10 15 7 15H2Z"],
];

export type Pattern = {
  cloth: string;
  warp: string;
  weft: string;
  paths: Motif;
};

export const PATTERNS: Pattern[] = Array.from({ length: 64 }, (_, index) => {
  const dye = (index * 3 + Math.floor(index / stitches.length)) % dyes.length;
  const [cloth, warp, weft] = dyes[dye];
  return { cloth, warp, weft, paths: stitches[index % stitches.length] };
});

export const AUTHOR: Pattern = {
  cloth: "#faece0", warp: "#38416a", weft: "#c45632",
  paths: ["M2 22Q2 12 12 12T22 22Z", "M7 6A5 5 0 1 1 17 6A5 5 0 1 1 7 6Z"],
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
