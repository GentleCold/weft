// The mark a file or a directory is listed with.

import { Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import { fileType, type FileGlyph } from "../lib/filetypes";
import { baseName } from "../lib/paths";
import { ICONS } from "./ui";

const GLYPHS: Record<FileGlyph, string> = {
  page: ICONS.file,
  lines: "M3 4H17M3 8H13M3 12H17M3 16H10",
  image: "M2 3H18V17H2ZM2 14 7 9 11 13 14 10 18 14M12.5 6.5H13.5",
  gear: "M3 5H9M15 5H17M12 3V7M3 10H5M11 10H17M8 8V12M3 15H9M15 15H17M12 13V17",
  lock: "M4 9H16V17H4ZM6.5 9V6a3.5 3.5 0 0 1 7 0V9M10 12V14",
  git: ICONS.branch,
  terminal: ICONS.terminal,
  markdown: "M2 15V5L6 10 10 5V15M15 5V15M12 12 15 15 18 12",
  table: "M2 3H18V17H2ZM2 8H18M2 12.5H18M8 8V17",
  box: "M2 6 10 2 18 6V14L10 18 2 14ZM2 6 10 10 18 6M10 10V18M6 4 14 8",
};

/** The mark of the file called `path`: its kind's letters or drawing, in
 *  its kind's colour. */
export function FileIcon(props: { path: string }): JSX.Element {
  const type = () => fileType(props.path);
  const drawn = () => {
    const { mark } = type();
    return typeof mark === "string" ? undefined : mark.glyph;
  };
  return (
    <span class={{ "file-icon": true, letters: !drawn() }} data-tone={type().tone} aria-hidden="true">
      <Show when={drawn()} fallback={type().mark as string}>
        {(name) => (
          <svg viewBox="0 0 20 20">
            <path d={GLYPHS[name()]} />
          </svg>
        )}
      </Show>
    </span>
  );
}

export function FolderIcon(props: { open?: boolean }): JSX.Element {
  return (
    <span class="file-icon folder" aria-hidden="true">
      <svg viewBox="0 0 20 20">
        <path d={props.open ? "M2 16V4H8L10 6H16V9M2 16 5 9H18L15 16Z" : ICONS.folder} />
      </svg>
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
