// The avatars of bots. Sixteen faces drawn to one rule: a square head in a
// pale colour from the palette, eyes and a mouth in ink, and here and there
// a part in white with an ink outline. Small enough to be told apart at the
// size of a line of text. No two faces are alike.

import { For } from "solid-js";
import type { JSX } from "@solidjs/web";

/** How a shape is drawn: white, or ink, each with an ink outline; white
 *  with none, for a light on something dark; or a line of ink. */
type Fill = "paper" | "ink" | "light" | "line";

interface Face {
  /** A palette colour, as the name of its CSS variable. */
  tile: string;
  /** The shapes, bottom first, in a square of 48. A shape may run past its edge. */
  shapes: [fill: Fill, d: string][];
}

/** A full circle as a path. */
const disc = (cx: number, cy: number, r: number) =>
  `M${cx - r} ${cy}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0z`;
/** Circles of one size on one line. */
const dots = (cy: number, r: number, ...cx: number[]) => cx.map((x) => disc(x, cy, r)).join("");
const box = (x: number, y: number, w: number, h: number) => `M${x} ${y}h${w}v${h}h${-w}z`;
/** A mouth in the middle, `w` wide: curved down by `d`, or straight. */
const smile = (y: number, w = 14, d = 6) => `M${24 - w / 2} ${y}q${w / 2} ${d} ${w} 0`;
const flat = (y: number, w = 12) => `M${24 - w / 2} ${y}h${w}`;

const FACES: Face[] = [
  // Two dots and a smile.
  {
    tile: "sky",
    shapes: [
      ["ink", dots(20, 4, 15, 33)],
      ["line", smile(31)],
    ],
  },
  // A visor with square eyes.
  {
    tile: "yellow",
    shapes: [
      ["paper", box(7, 12, 34, 14)],
      ["ink", box(14, 16, 6, 6) + box(28, 16, 6, 6)],
      ["line", flat(35)],
    ],
  },
  // One eye and a grille.
  {
    tile: "green",
    shapes: [
      ["paper", disc(24, 19, 10)],
      ["ink", disc(24, 19, 4)],
      ["line", "M17 33v7M24 33v7M31 33v7"],
    ],
  },
  // Asleep.
  {
    tile: "pink",
    shapes: [
      ["line", "M9 21q5 5 10 0M29 21q5 5 10 0"],
      ["ink", disc(24, 34, 3)],
    ],
  },
  // Round glasses.
  {
    tile: "violet",
    shapes: [
      ["paper", dots(20, 7.5, 14, 34)],
      ["ink", dots(20, 2.6, 14, 34)],
      ["line", flat(36, 10)],
    ],
  },
  // Square eyes and a zigzag.
  {
    tile: "teal",
    shapes: [
      ["ink", box(10, 14, 9, 9) + box(29, 14, 9, 9)],
      ["line", "M11 36l6.5-5 6.5 5 6.5-5 6.5 5"],
    ],
  },
  // A wink.
  {
    tile: "orange",
    shapes: [
      ["ink", disc(15, 20, 4)],
      ["line", "M28 20h10" + smile(31)],
    ],
  },
  // Square glasses.
  {
    tile: "red",
    shapes: [
      ["paper", box(6, 13, 15, 13) + box(27, 13, 15, 13)],
      ["ink", box(11, 17, 5, 5) + box(32, 17, 5, 5)],
      ["line", "M21 19h6" + smile(34, 10, 4)],
    ],
  },
  // Teeth.
  {
    tile: "green",
    shapes: [
      ["ink", dots(18, 4, 14, 34)],
      ["paper", box(12, 29, 24, 10)],
      ["line", "M20 29v10M28 29v10"],
    ],
  },
  // A mask over the lower half.
  {
    tile: "sky",
    shapes: [
      ["paper", box(-4, 27, 56, 26)],
      ["ink", dots(17, 4, 15, 33)],
      ["line", flat(37, 14)],
    ],
  },
  // Plus signs for eyes.
  { tile: "violet", shapes: [["line", "M10 20h10M15 15v10M28 20h10M33 15v10" + smile(33, 12, 5)]] },
  // A dark visor with two lights.
  {
    tile: "yellow",
    shapes: [
      ["ink", box(7, 13, 34, 12)],
      ["light", dots(19, 3, 15, 33)],
      ["line", smile(32, 12, 5)],
    ],
  },
  // A cap.
  {
    tile: "pink",
    shapes: [
      ["paper", box(-4, -4, 56, 16)],
      ["ink", dots(23, 4, 15, 33)],
      ["line", smile(33, 12, 5)],
    ],
  },
  // Tall eyes and a round mouth.
  {
    tile: "teal",
    shapes: [
      ["ink", box(13, 12, 5, 12) + box(30, 12, 5, 12)],
      ["paper", disc(24, 35, 4.5)],
    ],
  },
  // Two halves.
  {
    tile: "orange",
    shapes: [
      ["paper", box(-4, -4, 28, 56)],
      ["ink", dots(20, 4, 14, 34)],
      ["line", flat(34, 16)],
    ],
  },
  // A screen with a face on it.
  {
    tile: "red",
    shapes: [
      ["paper", box(7, 8, 34, 25)],
      ["ink", dots(18, 3.2, 17, 31) + dots(40, 2.2, 18, 30)],
      ["line", smile(24, 10, 4)],
    ],
  },
];

/** A bot's avatar. `index` beyond the set wraps around. */
export function Avatar(props: { index: number; size?: number }): JSX.Element {
  const face = () => FACES[props.index % FACES.length];
  return (
    <svg
      class="avatar"
      viewBox="0 0 48 48"
      width={props.size ?? 28}
      height={props.size ?? 28}
      style={{ "--tile": `var(--${face().tile})` }}
      aria-hidden="true"
    >
      <For each={face().shapes}>{([fill, d]) => <path class={`avatar-${fill}`} d={d} />}</For>
    </svg>
  );
}
