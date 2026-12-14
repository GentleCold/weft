// The avatars of bots. Sixteen patterns drawn to one rule, that of the logo:
// a square tile in a pale colour from the palette, covered from edge to edge
// by a pattern of cloth or of tiling, in white and in a second colour of the
// palette, every shape with an ink outline. Ink is the line and never the
// filling. Each pattern repeats two or three times across the tile, so it
// reads at the size of a line of text. No two are alike.

import { For } from "solid-js";
import type { JSX } from "@solidjs/web";

/** How a shape is drawn: white, the pattern's second colour or the colour
 *  of the tile, each with an ink outline. */
type Fill = "paper" | "tone" | "tile";

interface Pattern {
  /** A palette colour, as the name of its CSS variable. */
  tile: string;
  /** The second colour, as the name of its CSS variable. */
  tone: string;
  /** The shapes, bottom first, in a square of 48. They run past its edges. */
  shapes: [fill: Fill, d: string][];
}

/** A full circle as a path. */
const disc = (cx: number, cy: number, r: number) =>
  `M${cx - r} ${cy}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0z`;
const box = (x: number, y: number, w: number, h: number) => `M${x} ${y}h${w}v${h}h${-w}z`;
const shape = (...points: [number, number][]) => `M${points.map(([x, y]) => `${x} ${y}`).join("L")}z`;
/** A leaf from the middle of the tile to the corner `(x, y)`. */
const petal = (x: number, y: number) => `M24 24Q24 ${y} ${x} ${y}Q${x} 24 24 24z`;
/** A band across a corner, between the lines where x + y is `from` and `to`. */
const slant = (from: number, to: number) => shape([from + 6, -6], [to + 6, -6], [to - 54, 54], [from - 54, 54]);
/** A band `h` high that runs across in a zigzag, its lowest points at `y`. */
const zigzag = (y: number, h: number) => {
  const edge = [-12, 0, 12, 24, 36, 48, 60].map((x, at): [number, number] => [x, at % 2 ? y : y - 12]);
  return shape(...edge, ...edge.reverse().map(([x, top]): [number, number] => [x, top + h]));
};
/** All that lies under a line of waves at height `y`. */
const sea = (y: number) => `M-6 ${y}q6-8 12 0t12 0 12 0 12 0 12 0V54H-6z`;
/** A row of discs that touch, at height `y`; every other row stands half a disc aside. */
const scales = (y: number, aside: boolean) => [-12, 12, 36, 60].map((x) => disc(aside ? x : x + 12, y, 12)).join("");
/** A ray of a sun whose middle lies just under the tile, between two angles in degrees. */
const ray = (from: number, to: number) => {
  const at = (degrees: number): [number, number] => [
    Math.round(24 + 80 * Math.cos((degrees * Math.PI) / 180)),
    Math.round(52 - 80 * Math.sin((degrees * Math.PI) / 180)),
  ];
  return shape([24, 52], at(from), at(to));
};

const PATTERNS: Pattern[] = [
  // A weave: two bands down and two across, each over one and under the next.
  {
    tile: "sky",
    tone: "yellow",
    shapes: [
      ["paper", box(10, -4, 9, 56) + box(29, -4, 9, 56)],
      ["tone", box(-4, 10, 56, 9) + box(-4, 29, 56, 9)],
      // The stretch of each band down that lies over a band across.
      ["paper", box(29, -4, 9, 33) + box(10, 19, 9, 33)],
    ],
  },
  // Stripes across a corner.
  {
    tile: "yellow",
    tone: "sky",
    shapes: [
      ["paper", slant(13, 27) + slant(69, 83)],
      ["tone", slant(41, 55)],
    ],
  },
  // Scales, each row over the one under it.
  {
    tile: "teal",
    tone: "orange",
    shapes: [
      ["paper", scales(54, true)],
      ["tile", scales(42, false)],
      ["tone", scales(30, true)],
      ["tile", scales(18, false)],
      ["paper", scales(6, true)],
      ["tile", scales(-6, false)],
    ],
  },
  // Zigzag bands.
  {
    tile: "pink",
    tone: "violet",
    shapes: [
      ["tone", zigzag(-3, 9) + zigzag(33, 9)],
      ["paper", zigzag(15, 9) + zigzag(51, 9)],
    ],
  },
  // A check.
  {
    tile: "violet",
    tone: "yellow",
    shapes: [
      ["paper", box(-4, -4, 20, 20) + box(32, -4, 20, 20) + box(-4, 32, 20, 20) + box(32, 32, 20, 20)],
      ["tone", box(16, 16, 16, 16)],
    ],
  },
  // A basket weave: pairs of bands, lying and standing by turns.
  {
    tile: "green",
    tone: "pink",
    shapes: [
      ["paper", box(-4, -4, 28, 16) + box(-4, 12, 28, 12) + box(24, 24, 28, 12) + box(24, 36, 28, 16)],
      ["tone", box(24, -4, 12, 28) + box(36, -4, 16, 28) + box(-4, 24, 16, 28) + box(12, 24, 12, 28)],
    ],
  },
  // Bricks.
  {
    tile: "orange",
    tone: "yellow",
    shapes: [
      ["paper", box(-12, -4, 24, 16) + box(12, -4, 24, 16) + box(36, -4, 24, 16) + box(-4, 12, 28, 12)],
      ["paper", box(-12, 24, 24, 12) + box(36, 24, 24, 12) + box(-4, 36, 28, 16) + box(24, 36, 28, 16)],
      ["tone", box(24, 12, 28, 12) + box(12, 24, 24, 12)],
    ],
  },
  // Waves, one behind the other.
  {
    tile: "sky",
    tone: "teal",
    shapes: [
      ["paper", sea(12)],
      ["tone", sea(24)],
      ["paper", sea(36)],
      ["tone", sea(48)],
    ],
  },
  // Two tall diamonds, side by side.
  {
    tile: "red",
    tone: "yellow",
    shapes: [
      ["paper", shape([12, -6], [24, 24], [12, 54], [0, 24])],
      ["tone", shape([36, -6], [48, 24], [36, 54], [24, 24])],
    ],
  },
  // Rings round a corner.
  {
    tile: "yellow",
    tone: "pink",
    shapes: [
      ["paper", disc(0, 48, 44)],
      ["tone", disc(0, 48, 32)],
      ["paper", disc(0, 48, 20)],
      ["tone", disc(0, 48, 8)],
    ],
  },
  // Triangles in two rows.
  {
    tile: "teal",
    tone: "violet",
    shapes: [
      ["paper", shape([0, 25], [12, 1], [24, 25]) + shape([24, 25], [36, 1], [48, 25])],
      ["tone", shape([-1.5, 52], [12, 25], [25.5, 52]) + shape([22.5, 52], [36, 25], [49.5, 52])],
    ],
  },
  // Stripes.
  {
    tile: "green",
    tone: "yellow",
    shapes: [
      ["paper", box(6, -4, 12, 56)],
      ["tone", box(30, -4, 12, 56)],
    ],
  },
  // An hourglass from edge to edge.
  {
    tile: "violet",
    tone: "pink",
    shapes: [
      ["paper", shape([-6, -6], [54, -6], [24, 24])],
      ["tone", shape([-6, 54], [54, 54], [24, 24])],
    ],
  },
  // Stairs, one flight before the other.
  {
    tile: "pink",
    tone: "sky",
    shapes: [
      [
        "paper",
        shape([-6, 54], [-6, 36], [12, 36], [12, 24], [24, 24], [24, 12], [36, 12], [36, -6], [54, -6], [54, 54]),
      ],
      ["tone", shape([24, 54], [24, 36], [36, 36], [36, 24], [54, 24], [54, 54])],
    ],
  },
  // The rays of a sun.
  {
    tile: "orange",
    tone: "yellow",
    shapes: [
      ["paper", ray(-10, 36) + ray(144, 190)],
      ["tone", ray(72, 108)],
      ["paper", disc(24, 52, 14)],
    ],
  },
  // Four leaves that meet in the middle.
  {
    tile: "red",
    tone: "sky",
    shapes: [
      ["paper", petal(-3, -3) + petal(51, 51)],
      ["tone", petal(51, -3) + petal(-3, 51)],
    ],
  },
];

/** A bot's avatar. `index` beyond the set wraps around. */
export function Avatar(props: { index: number; size?: number }): JSX.Element {
  const pattern = () => PATTERNS[props.index % PATTERNS.length];
  return (
    <svg
      class="avatar"
      viewBox="0 0 48 48"
      width={props.size ?? 28}
      height={props.size ?? 28}
      style={{
        "--tile": `var(--${pattern().tile})`,
        "--tone": `var(--${pattern().tone})`,
      }}
      aria-hidden="true"
    >
      <For each={pattern().shapes}>{([fill, d]) => <path class={`avatar-${fill}`} d={d} />}</For>
    </svg>
  );
}
