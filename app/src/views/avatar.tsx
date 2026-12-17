import { createMemo } from "solid-js";
import type { JSX } from "@solidjs/web";

import { AUTHOR, fabric, PATTERNS, type Pattern } from "../lib/patterns";

export function ProjectMark(props: { id: string; size?: number }): JSX.Element {
  const design = createMemo(() => fabric(props.id));
  return (
    <svg class="project-mark" aria-hidden="true" viewBox="0 0 32 28"
      width={props.size ?? 32} height={(props.size ?? 32) * 7 / 8} fill={design().warp}>
      <path fill={design().weft} d="M21 2H26Q30 2 30 6L31 18Q31 19 30 19H21Z" />
      <path d="M23 3Q28 3 28 8V19H23Z" opacity=".44" />
      <path d="M2 7Q2 2 7 2H27Q25 3 25 6V21Q25 23 23 23H4Q2 23 2 21Z" />
      <path d={design().paths[0]} fill={design().cloth} opacity=".81" />
      <path d={design().paths[1]} fill={design().weft} />
      <path d="M3 20.5H24" stroke={design().cloth} stroke-opacity=".75" />
      <path d="M5 23V25M9 23V25M13 23V25M17 23V25M21 23V25"
        stroke={design().warp} stroke-width="2" stroke-linecap="round" />
    </svg>
  );
}

function Swatch(props: { pattern: Pattern; size: number; author?: boolean }): JSX.Element {
  return (
    <svg class={props.author ? "avatar user-mark" : "avatar"} aria-hidden="true"
      viewBox="-2 -2 28 28" width={props.size} height={props.size}
      style={{ background: props.pattern.cloth, color: props.pattern.warp }} fill-rule="evenodd">
      <g stroke-linejoin="round" stroke-width="1">
      <path stroke={props.pattern.warp} fill={props.pattern.warp} d={props.pattern.paths[0]} />
      <path stroke={props.pattern.weft} fill={props.pattern.weft} d={props.pattern.paths[1]} />
      </g>
    </svg>
  );
}

export function Avatar(props: { index: number; size?: number }): JSX.Element {
  return <Swatch pattern={PATTERNS[props.index] ?? PATTERNS[0]} size={props.size ?? 28} />;
}

export function UserMark(): JSX.Element {
  return <Swatch pattern={AUTHOR} size={28} author />;
}
