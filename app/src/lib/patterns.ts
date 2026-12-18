// Eight quilt blocks, each cut from three shades of a single dye.
// Keep the seams broad enough to read at the smallest size in the list.
type Motif = readonly [front: string, back: string, light: string];
type Dye = readonly [cloth: string, warp: string, weft: string];

const dyes: Dye[] = [
  ["#e2e9fa", "#384e95", "#839fe0"],
  ["#d5eee8", "#206461", "#66b7a6"],
  ["#ffded6", "#9c4136", "#e4836a"],
  ["#eee3fb", "#63438e", "#ac8cda"],
  ["#ffe9be", "#905128", "#e4a04d"],
  ["#d9edf8", "#295a7e", "#64a8ca"],
  ["#f9e0ec", "#923f66", "#db83ae"],
  ["#e4edd2", "#476535", "#96b260"],
];

const sun = (x: number, y: number, r: number) =>
  `M${x - r} ${y}a${r} ${r} 0 1 0 ${r * 2} 0a${r} ${r} 0 1 0 ${-r * 2} 0`;

// The 32-unit blocks bleed to the rounded edge. The last cut is undyed.
const blocks: Motif[] = [
  // Two hills
  ["M0 32V23Q8 24 15 18T32 13V32Z", "M0 32V12Q9 12 18 21T32 25V32Z", sun(19, 9, 5)],
  // Dahlia
  ["M16 16Q-1 14 4 4Q14-1 16 16Q33 18 28 28Q18 33 16 16Z",
    "M16 16Q18-1 28 4Q33 14 16 16Q14 33 4 28Q-1 18 16 16Z", sun(16, 16, 4)],
  // Summit
  ["M-2 32 11 9 24 32Z", "M6 32 22 5 38 32Z", "M16 15 22 5 28 15 24 13 22 16 20 13Z"],
  // Rising moon
  ["M0 14Q10 14 16 22T32 28V32H0Z", "M0 29Q10 29 16 21T32 14V32H0Z", sun(16, 12, 8)],
  // Folded star
  ["M0 16 11 11 16 0 21 11 32 16 21 21 16 32 11 21Z",
    "M3 3 16 9 29 3 23 16 29 29 16 23 3 29 9 16Z", "M10 16 16 10 22 16 16 22Z"],
  // Sprout
  ["M16 32Q0 28 2 12Q18 13 16 32Z", "M16 32Q14 8 31 5Q34 23 16 32Z", sun(12, 7, 5)],
  // Rainbow
  ["M0 32V23A16 16 0 0 1 32 23V32Z", "M0 0H32V32H0Z", "M6 32V23A10 10 0 0 1 26 23V32H21V23A5 5 0 0 0 11 23V32Z"],
  // Sail
  ["M1 24H31L24 32H9Z M15 3V21H2Z", "M18 7 30 21H18Z", "M0 24Q8 22 16 25T32 24V28Q24 31 16 29T0 28Z"],
];

export type Pattern = { cloth: string; warp: string; weft: string; paths: Motif };

export const PATTERNS: Pattern[] = Array.from({ length: 64 }, (_, index) => {
  const [cloth, warp, weft] = dyes[(index * 3 + Math.floor(index / blocks.length)) % dyes.length];
  return { cloth, warp, weft, paths: blocks[index % blocks.length] };
});

export const AUTHOR: Pattern = {
  cloth: "#e5e5eb", warp: "#535774", weft: "#9297b1",
  paths: ["M2 32Q3 19 16 19T30 32Z", sun(16, 11, 7), "M10 19Q16 25 22 19L16 29Z"],
};

// A project's folded swatch shares the palette, with a stitched hem.
export function fabric(id: string) {
  let seed = 0;
  for (let i = 0; i < id.length; i++) seed = (Math.imul(seed, 31) + id.charCodeAt(i)) >>> 0;
  const [cloth, warp, weft] = dyes[seed % dyes.length];
  return { cloth, warp, weft, offset: (seed >>> 3) % 4 };
}
