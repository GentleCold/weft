// The avatars of bots. Sixteen tiles drawn to one rule: a pale ground from
// the palette and a pattern laid over it in white, the ground's own colour
// and ink, every shape outlined in ink. No two tiles share a pattern.

import { For } from "solid-js";
import type { JSX } from "@solidjs/web";

import { AVATARS } from "../proto";

/** What fills a shape: white, the tile's own colour, or ink. */
type Fill = "paper" | "tile" | "ink";

interface Pattern {
  /** A palette colour, as the name of its CSS variable. */
  tile: string;
  /** The shapes, bottom first. A shape may run past the tile's edge. */
  shapes: [fill: Fill, d: string][];
}

/** A full circle as a path. */
const disc = (cx: number, cy: number, r: number) =>
  `M${cx - r} ${cy}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0z`;
const discs = (cy: number, r: number, ...cx: number[]) => cx.map((x) => disc(x, cy, r)).join("");

const PATTERNS: Pattern[] = [
  // Quarter rounds from the four corners.
  {
    tile: "sky",
    shapes: [
      ["paper", discs(0, 21, 0, 48) + discs(48, 21, 0, 48)],
      ["ink", disc(24, 24, 4)],
    ],
  },
  // A checker.
  {
    tile: "yellow",
    shapes: [
      ["paper", "M-4-4h20v20H-4zM32-4h20v20H32zM-4 32h20v20H-4zM32 32h20v20H32z"],
      ["ink", "M16 16h16v16H16z"],
    ],
  },
  // A pinwheel.
  { tile: "green", shapes: [["paper", "M-4-4h28v28zM52-4v28H24zM52 52H24V24zM-4 52V24h28z"]] },
  // A target.
  {
    tile: "pink",
    shapes: [
      ["paper", disc(24, 24, 19)],
      ["tile", disc(24, 24, 12)],
      ["ink", disc(24, 24, 4.5)],
    ],
  },
  // Twill.
  {
    tile: "violet",
    shapes: [["paper", "M17-4h14L-4 31V17zM45-4h14L-4 59V45zM73-4h14L-4 87V73z"]],
  },
  // Scales.
  {
    tile: "teal",
    shapes: [
      ["paper", discs(52, 12, 0, 24, 48)],
      ["tile", discs(40, 12, -12, 12, 36, 60)],
      ["paper", discs(28, 12, 0, 24, 48)],
      ["tile", discs(16, 12, -12, 12, 36, 60)],
      ["paper", discs(4, 12, 0, 24, 48)],
      ["tile", discs(-8, 12, -12, 12, 36, 60)],
    ],
  },
  // Chevrons.
  {
    tile: "orange",
    shapes: [
      [
        "paper",
        [-18, 6, 30]
          .map((y) => `M-12 ${y}l12 12 12-12 12 12 12-12 12 12 12-12v12l-12 12-12-12-12 12-12-12-12 12-12-12z`)
          .join(""),
      ],
    ],
  },
  // Diamonds.
  {
    tile: "red",
    shapes: [
      ["paper", "M24 5l19 19-19 19L5 24zM0-10L10 0 0 10-10 0zM48-10L58 0 48 10 38 0zM0 38l10 10L0 58l-10-10z"],
      ["paper", "M48 38l10 10-10 10-10-10z"],
      ["ink", "M24 17l7 7-7 7-7-7z"],
    ],
  },
  // A rainbow from one corner.
  {
    tile: "green",
    shapes: [
      ["paper", disc(0, 48, 43)],
      ["tile", disc(0, 48, 30)],
      ["paper", disc(0, 48, 17)],
    ],
  },
  // Dots.
  {
    tile: "sky",
    shapes: [
      ["paper", discs(12, 8, 12, 36) + discs(36, 8, 12, 36)],
      ["ink", disc(24, 24, 4.5)],
    ],
  },
  // Squares, one in another.
  {
    tile: "violet",
    shapes: [
      ["paper", "M6 6h36v36H6z"],
      ["tile", "M14 14h20v20H14z"],
      ["ink", "M21 21h6v6h-6z"],
    ],
  },
  // Four petals.
  {
    tile: "yellow",
    shapes: [
      [
        "paper",
        "M24 24C24 12 16 5 5 5 5 16 12 24 24 24zM24 24C24 12 32 5 43 5 43 16 36 24 24 24z" +
          "M24 24C24 36 32 43 43 43 43 32 36 24 24 24zM24 24C24 36 16 43 5 43 5 32 12 24 24 24z",
      ],
      ["ink", disc(24, 24, 3.5)],
    ],
  },
  // An hourglass.
  {
    tile: "pink",
    shapes: [
      ["paper", "M-4-4h56L24 24zM-4 52h56L24 24z"],
      ["ink", disc(9, 24, 3.5) + disc(39, 24, 3.5)],
    ],
  },
  // Steps, and a sun over them.
  {
    tile: "teal",
    shapes: [
      ["paper", "M-4 52V36h16V24h12V12h12V-4h16v56z"],
      ["ink", disc(12, 12, 5)],
    ],
  },
  // Bricks.
  {
    tile: "orange",
    shapes: [
      ["paper", "M3 4h18v10H3zM27 4h18v10H27zM-9 19H9v10H-9zM15 19h18v10H15zM39 19h18v10H39z"],
      ["paper", "M3 34h18v10H3zM27 34h18v10H27z"],
    ],
  },
  // Waves.
  {
    tile: "red",
    shapes: [
      ["paper", [9, 29].map((y) => `M-4 ${y}q12-10 24 0t24 0 24 0v10q-12-10-24 0t-24 0-24 0z`).join("")],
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
      style={{ "--tile": `var(--${pattern().tile})` }}
      aria-hidden="true"
    >
      <For each={pattern().shapes}>{([fill, d]) => <path class={`avatar-${fill}`} d={d} />}</For>
    </svg>
  );
}

/** Every bot avatar, to choose one from. */
export function AvatarPicker(props: { value: number | null; onChange: (index: number) => void }): JSX.Element {
  return (
    <div class="avatar-picker" role="radiogroup">
      <For each={Array.from({ length: AVATARS }, (_, index) => index)}>
        {(index) => (
          <button
            type="button"
            role="radio"
            aria-checked={props.value === index ? "true" : "false"}
            class={{ on: props.value === index }}
            onClick={() => props.onChange(index)}
          >
            <Avatar index={index} size={34} />
          </button>
        )}
      </For>
    </div>
  );
}
