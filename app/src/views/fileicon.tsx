// The mark a file or a directory is listed with.

import { Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import { fileType, type FileGlyph } from "../lib/filetypes";
import { baseName } from "../lib/paths";

const GLYPHS: Record<FileGlyph, string> = {
  page: "M5.5 3h5.5l4 4v10h-9.5zM11 3v4h4",
  lines: "M4 5.5h12M4 10h12M4 14.5h7",
  image: "M3 4h14v12H3zM3.7 13.3L7 10l3.5 3.5L13 11l3.3 3.3M12.5 7h1v1h-1z",
  gear:
    "M10 7a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM10 2.5V5M10 15v2.5M2.5 10H5M15 10h2.5" +
    "M4.7 4.7l1.8 1.8M13.5 13.5l1.8 1.8M4.7 15.3l1.8-1.8M13.5 6.5l1.8-1.8",
  lock: "M5 9h10v8H5zM7 9V6a3 3 0 0 1 6 0v3",
  git: "M10 2.5l7.5 7.5-7.5 7.5L2.5 10zM10 7v6M10 9l3 2",
  terminal: "M3 4h14v12H3zM6 8l3 2.5L6 13M11 13h3",
  markdown: "M2.5 14.5v-9l3.5 4 3.5-4v9M15.5 5.5v9M13 12l2.5 2.5L18 12",
  table: "M3 4h14v12H3zM3 8h14M3 12h14M8 4v12",
  box: "M10 3l7 4v7l-7 4-7-4V7zM3.7 7.4L10 11l6.3-3.6M10 11v6.5",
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
    <span class="file-icon" data-tone={type().tone} aria-hidden="true">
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
        <path d={props.open ? "M3 16V5h5l2 2h6v2.5M3 16l2.5-6.5h13L16 16z" : "M3 5h5l2 2h7v9H3z"} />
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
