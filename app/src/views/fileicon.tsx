// The mark a file or a directory is listed with.

import { Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import { fileType, type FileGlyph } from "../lib/filetypes";
import { baseName } from "../lib/paths";

const GLYPHS: Record<FileGlyph, string> = {
  page: "M5.5 2.5h6l3 3v12h-9zM11.5 2.5v3h3",
  lines: "M4 5.5h12M4 10h12M4 14.5h7",
  image: "M3 4h14v12H3zM3 13.5l4-4 3.5 3.5 2.5-2.5 4 4M12.5 7h1v1h-1z",
  gear:
    "M10 7a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM10 2.5V5M10 15v2.5M2.5 10H5M15 10h2.5" +
    "M4.7 4.7l1.8 1.8M13.5 13.5l1.8 1.8M4.7 15.3l1.8-1.8M13.5 6.5l1.8-1.8",
  lock: "M5 9h10v8H5zM7 9V6a3 3 0 0 1 6 0v3",
  git: "M10 2.5l7.5 7.5-7.5 7.5L2.5 10zM10 7v6M10 9l3 2",
  terminal: "M3 4h14v12H3zM6 8l3 2.5L6 13M11 13h3",
  markdown: "M2.5 5h15v10h-15zM5 12.5v-5l2.5 3 2.5-3v5M14 7.5v5M12 10.5l2 2 2-2",
  table: "M3 4h14v12H3zM3 8h14M3 12h14M8 4v12",
  box: "M3 7l7-4 7 4v7l-7 4-7-4zM3 7l7 4 7-4M10 11v7",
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
        <path d={props.open ? "M2.5 16V4.5h5l2 2h6.5V9M2.5 16l2.5-7h13l-2.5 7z" : "M2.5 4.5h5l2 2h8v9.5h-15z"} />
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
