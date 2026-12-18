import type { JSX } from "@solidjs/web";

import { fabric } from "../lib/patterns";
import { Icon } from "./ui";

export function ProjectMark(props: { id: string; size?: number }): JSX.Element {
  return (
    <span class="project-mark" aria-hidden="true" style={{ color: fabric(props.id), width: (props.size ?? 19) + "px" }}>
      <Icon name="project" />
    </span>
  );
}
