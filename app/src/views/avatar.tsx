import { createMemo } from "solid-js";
import type { JSX } from "@solidjs/web";

import { AUTHOR, fabric, PATTERNS, type Pattern } from "../lib/patterns";

export function ProjectMark(props: { id: string; size?: number }): JSX.Element {
  const design = createMemo(() => fabric(props.id));
  return (
    <svg class="project-mark" aria-hidden="true" viewBox="0 0 32 28"
      width={props.size ?? 26} height={(props.size ?? 26) * 7 / 8} fill={design().warp}>
      <path d="M2 7Q2 3 6 3H12L16 7H26Q30 7 30 11V21Q30 25 26 25H6Q2 25 2 21Z" />
      <path d="M2 11H30V21Q30 25 26 25H6Q2 25 2 21Z" fill={design().weft} />
      <path d="M5 19H27" fill="none" stroke={design().cloth} stroke-width="2.5"
        stroke-dasharray="4 3" stroke-dashoffset={design().offset} />
    </svg>
  );
}

function Swatch(props: { pattern: Pattern; size: number; author?: boolean }): JSX.Element {
  return (
    <svg class={props.author ? "avatar user-mark" : "avatar"} aria-hidden="true"
      viewBox="0 0 32 32" width={props.size} height={props.size} style={{ background: props.pattern.cloth }}>
      <path fill={props.pattern.weft} d={props.pattern.paths[1]} />
      <path fill={props.pattern.warp} d={props.pattern.paths[0]} />
      <path fill="#fffaf2" d={props.pattern.paths[2]} />
    </svg>
  );
}

export function Avatar(props: { index: number; size?: number }): JSX.Element {
  return <Swatch pattern={PATTERNS[props.index] ?? PATTERNS[0]} size={props.size ?? 28} />;
}

export function UserMark(): JSX.Element {
  return <Swatch pattern={AUTHOR} size={28} author />;
}
