// The faces of bots and of the user. Sixteen bot avatars drawn to one rule:
// a pale tile from the palette, a white figure outlined in ink, two eyes and
// a mouth. The user's avatar is a plain bust on the primary colour.

import { For, Match, Show, Switch } from "solid-js";
import type { JSX } from "@solidjs/web";

import { AVATARS } from "../proto";

type Eyes = "dot" | "tall" | "shut" | "one";
type Mouth = "smile" | "flat" | "round" | "none";

interface Face {
  /** A palette colour, as the name of its CSS variable. */
  tile: string;
  /** The outlines behind the head: ears, an antenna. */
  back?: string;
  head: string;
  /** Where the face sits: its centre line and the height of the eyes. */
  at: [x: number, y: number];
  eyes: Eyes;
  mouth: Mouth;
}

const FACES: Face[] = [
  { tile: "sky", head: "M24 11a14 14 0 1 0 0 28 14 14 0 0 0 0-28z", at: [24, 23], eyes: "dot", mouth: "smile" },
  {
    tile: "yellow",
    head: "M16 12h16a6 6 0 0 1 6 6v15a6 6 0 0 1-6 6H16a6 6 0 0 1-6-6V18a6 6 0 0 1 6-6z",
    at: [24, 23],
    eyes: "tall",
    mouth: "flat",
  },
  { tile: "green", head: "M24 9l16 29H8z", at: [24, 28], eyes: "dot", mouth: "smile" },
  { tile: "pink", head: "M24 8l16 17-16 17L8 25z", at: [24, 23], eyes: "shut", mouth: "smile" },
  { tile: "violet", head: "M24 9l13 7.5v16L24 40l-13-7.5v-16z", at: [24, 23], eyes: "tall", mouth: "round" },
  {
    tile: "teal",
    head: "M10 40V24a14 14 0 0 1 28 0v16l-4.7-4-4.6 4-4.7-4-4.7 4-4.6-4z",
    at: [24, 22],
    eyes: "tall",
    mouth: "round",
  },
  {
    tile: "orange",
    head: "M10 11l8 6h12l8-6v22a6 6 0 0 1-6 6H16a6 6 0 0 1-6-6z",
    at: [24, 25],
    eyes: "dot",
    mouth: "smile",
  },
  {
    tile: "red",
    back: "M13 10a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9zM35 10a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9z",
    head: "M24 14a13 13 0 1 0 0 26 13 13 0 0 0 0-26z",
    at: [24, 25],
    eyes: "dot",
    mouth: "flat",
  },
  {
    tile: "green",
    back: "M17 5a3 3 0 0 1 3 3v12h-6V8a3 3 0 0 1 3-3zM31 5a3 3 0 0 1 3 3v12h-6V8a3 3 0 0 1 3-3z",
    head: "M24 17a12 12 0 1 0 0 24 12 12 0 0 0 0-24z",
    at: [24, 27],
    eyes: "dot",
    mouth: "round",
  },
  {
    tile: "sky",
    back: "M24 16V9M24 5.5a2.2 2.2 0 1 0 0 4.4 2.2 2.2 0 0 0 0-4.4z",
    head: "M13 16h22a3 3 0 0 1 3 3v17a3 3 0 0 1-3 3H13a3 3 0 0 1-3-3V19a3 3 0 0 1 3-3z",
    at: [24, 25],
    eyes: "one",
    mouth: "flat",
  },
  {
    tile: "violet",
    head: "M24 7c6 9 13 15 13 22a13 13 0 0 1-26 0c0-7 7-13 13-22z",
    at: [24, 27],
    eyes: "dot",
    mouth: "smile",
  },
  {
    tile: "yellow",
    head: "M14 38a8 8 0 0 1-1.5-15.8A10.5 10.5 0 0 1 32.6 19 9.5 9.5 0 0 1 35 38z",
    at: [23.5, 27],
    eyes: "shut",
    mouth: "smile",
  },
  {
    tile: "pink",
    head: "M24 7l4.6 10.6L40 18.9l-8.6 7.7L33.9 38 24 32.1 14.1 38l2.5-11.4L8 18.9l11.4-1.3z",
    at: [24, 22.5],
    eyes: "dot",
    mouth: "none",
  },
  { tile: "teal", head: "M17 10h14l8 8v14l-8 8H17l-8-8V18z", at: [24, 23], eyes: "one", mouth: "smile" },
  {
    tile: "orange",
    head: "M24 8c8 0 13 10 13 18.5a13 13 0 0 1-26 0C11 18 16 8 24 8z",
    at: [24, 25],
    eyes: "tall",
    mouth: "smile",
  },
  {
    tile: "red",
    head: "M17 14h14a12 12 0 0 1 0 24H17a12 12 0 0 1 0-24z",
    at: [24, 24],
    eyes: "shut",
    mouth: "round",
  },
];

function Features(props: { face: Face }): JSX.Element {
  const x = () => props.face.at[0];
  const y = () => props.face.at[1];
  return (
    <g class="avatar-face">
      <Switch>
        <Match when={props.face.eyes === "dot"}>
          <circle cx={x() - 5} cy={y()} r="1.9" />
          <circle cx={x() + 5} cy={y()} r="1.9" />
        </Match>
        <Match when={props.face.eyes === "tall"}>
          <ellipse cx={x() - 5} cy={y()} rx="1.7" ry="2.9" />
          <ellipse cx={x() + 5} cy={y()} rx="1.7" ry="2.9" />
        </Match>
        <Match when={props.face.eyes === "shut"}>
          <path class="avatar-line" d={`M${x() - 7.5} ${y()}q2.5 2.4 5 0M${x() + 2.5} ${y()}q2.5 2.4 5 0`} />
        </Match>
        <Match when={props.face.eyes === "one"}>
          <circle class="avatar-eye" cx={x()} cy={y()} r="4.6" />
          <circle cx={x()} cy={y()} r="1.9" />
        </Match>
      </Switch>
      <Switch>
        <Match when={props.face.mouth === "smile"}>
          <path class="avatar-line" d={`M${x() - 3.5} ${y() + 6}q3.5 3 7 0`} />
        </Match>
        <Match when={props.face.mouth === "flat"}>
          <path class="avatar-line" d={`M${x() - 3} ${y() + 7}h6`} />
        </Match>
        <Match when={props.face.mouth === "round"}>
          <circle class="avatar-eye" cx={x()} cy={y() + 7.5} r="1.8" />
        </Match>
      </Switch>
    </g>
  );
}

/** A bot's avatar. `index` beyond the set wraps around. */
export function Avatar(props: { index: number; size?: number }): JSX.Element {
  const face = () => FACES[props.index % FACES.length];
  return (
    <svg
      class="avatar"
      viewBox="0 0 48 48"
      width={props.size ?? 28}
      height={props.size ?? 28}
      style={{ background: `var(--${face().tile})` }}
      aria-hidden="true"
    >
      <Show when={face().back}>{(back) => <path class="avatar-shape" d={back()} />}</Show>
      <path class="avatar-shape" d={face().head} />
      <Features face={face()} />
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
