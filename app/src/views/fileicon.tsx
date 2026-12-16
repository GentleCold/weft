// The mark a file or a directory is listed with.

import { createMemo, Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import { fileType } from "../lib/filetypes";
import { FILE_ICONS, ICONS } from "../lib/icons";
import { baseName } from "../lib/paths";
import { Drawing } from "./ui";

export function FileIcon(props: { path: string }): JSX.Element {
  const type = createMemo(() => fileType(props.path));
  return (
    <span class="file-icon" data-tone={type().tone} data-mark={type().mark} aria-hidden="true">
      <Drawing shape={FILE_ICONS[type().mark]} />
    </span>
  );
}

export function FolderIcon(props: { open?: boolean }): JSX.Element {
  return (
    <span class="file-icon folder" aria-hidden="true">
      <Drawing shape={props.open ? ICONS.openFolder : ICONS.folder} />
    </span>
  );
}

/** A path as a name and, quieter, the directory it is in. */
export function PathLabel(props: { path: string }): JSX.Element {
  // Git names a directory with a slash at its end.
  const path = () => props.path.replace(/[\\/]+$/, "");
  const name = () => baseName(path());
  const dir = () => path().slice(0, Math.max(0, path().length - name().length)).replace(/[\\/]+$/, "");
  return (
    <span class="path-label mono">
      <span class="path-name">{name()}</span>
      <Show when={dir()}>
        <span class="path-dir">{dir()}</span>
      </Show>
    </span>
  );
}
