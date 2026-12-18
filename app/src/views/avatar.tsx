import { createMemo } from "solid-js";
import type { JSX } from "@solidjs/web";

import { AUTHOR, fabric, PATTERNS, type Pattern } from "../lib/patterns";

export function ProjectMark(props: { id: string; size?: number }): JSX.Element {
  const design = createMemo(() => fabric(props.id));
  return (
    <svg class="project-mark" aria-hidden="true" viewBox="0 0 32 28"
      width={props.size ?? 32} height={(props.size ?? 32) * 7 / 8} fill={design().warp}>
      <rect x="5" y="6" width="25" height="20" rx="5" fill={design().weft} />
      <rect x="1" y="1" width="26" height="22" rx="5" stroke={design().cloth} stroke-width="1.5" />
      <g transform="translate(2 2) scale(.9)">
        <path d={design().paths[0]} fill={design().cloth} opacity=".9" />
        <path d={design().paths[1]} fill={design().weft} />
      </g>
    </svg>
  );
}

function Swatch(props: { pattern: Pattern; size: number; author?: boolean }): JSX.Element {
  return (
    <svg class={props.author ? "avatar user-mark" : "avatar"} aria-hidden="true"
      viewBox="-2 -2 28 28" width={props.size} height={props.size}
      style={{ background: props.pattern.cloth, color: props.pattern.warp }} fill="none">
      <g transform={`rotate(${props.pattern.angle ?? 0} 12 12)`} stroke-linecap="round" stroke-linejoin="round">
        <path stroke={props.pattern.warp} stroke-width="4.1" d={props.pattern.paths[0]} />
        <path stroke={props.pattern.cloth} stroke-width="5.6" d={props.pattern.paths[1]} />
        <path stroke={props.pattern.weft} stroke-width="4.1" d={props.pattern.paths[1]} />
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
