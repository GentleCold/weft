// The mark a file or a directory is listed with.

import { Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import { fileType, type FileGlyph } from "../lib/filetypes";
import { baseName } from "../lib/paths";
import { ICONS } from "./ui";

const GLYPHS: Record<FileGlyph, string> = {
  typed: "M3 5V3H17V5M10 3V16M7 16H13M3 10V14M17 10V14",
  script: "M17 5H8L3 10 8 15H17M14 8 17 10 14 12M8 10H10",
  braces: "M8 3H6V8L3 10 6 12V17H8M12 3H14V8L17 10 14 12V17H12",
  rust: "M3 8 6 5H14L17 8V13H3ZM3 10 1.5 6M17 10 18.5 6M6 13 4 16M14 13 16 16M7 9V10M13 9V10",
  python: "M6 6V3H14V8L12 10H8L6 12V17H14V14M3 13V9L5 7H10M17 7V11L15 13H10",
  go: "M2 6H8M1 10H5M3 14H7M12 5H15L18 8V12L15 15H12L9 12V8ZM12 9V10M15 9V10",
  hex: "M17 6 10 2 3 6V14L10 18 17 14M12 7H8V13H12",
  cpp: "M16 5 10 2 3 6V14L10 18 16 15M7 10H11M9 8V12M14 10H18M16 8V12",
  grid: "M7 3 5 17M15 3 13 17M3 7H17M3 13H17",
  cup: "M3 8H14V12L12 15H5L3 12ZM14 9H18V12H14M3 18H15M8 5 10 2",
  kite: "M3 3H17L10 10 17 17H3ZM3 17 10 10 3 3",
  swift: "M3 5 11 10 8 3 17 12V16L13 14 8 16 3 12 8 13Z",
  gem: "M2 8 6 3H14L18 8 10 17ZM2 8H18M8 3 7 8 10 17 13 8 12 3",
  database: "M3 6C3 2 17 2 17 6S3 10 3 6V14C3 18 17 18 17 14V6M3 10C3 14 17 14 17 10",
  network: "M8 2H12V6H8ZM2 13H6V17H2ZM14 13H18V17H14ZM10 6V10M4 13V10H16V13",
  code: "M6 5 2 10 6 15M14 5 18 10 14 15M12 3 8 17",
  vue: "M2 4H6L10 10 14 4H18L10 17Z",
  tree: "M3 3V14H7M3 6H8M10 4H17V8H10ZM10 12H17V16H10Z",
  diff: "M3 6H11M7 2V10M9 15H17",
  build: "M3 16 11 8V4L16 2 13 6 15 8 18 5 17 10 13 11 6 18Z",
  document: "M4 2H12L16 6V18H4ZM8 8H11M8 11H13M8 14H12",
  slides: "M2 3H18V14H2ZM10 14V17M7 18H13M6 10V9M10 10V6M14 10V8",
  package: "M2 11H18L14 16H6ZM4 8V6H7V8M10 8V3H13V8M16 8V6",
  chip: "M5 5H15V15H5ZM8 2V5M12 2V5M8 15V18M12 15V18M2 8H5M2 12H5M15 8H18M15 12H18M9 9H11V11H9Z",
  bolt: "M11 2 4 11H9L8 18 16 8H11Z",
  moon: "M15 10A6 6 0 1 1 10 5 5 5 0 0 0 15 10ZM14 4H17M15.5 2.5V5.5",
  lambda: "M4 3H7L14 17H17M4 17 10 9",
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

export function FileIcon(props: { path: string }): JSX.Element {
  const type = () => fileType(props.path);
  return (
    <span class="file-icon" data-tone={type().tone} aria-hidden="true">
      <svg viewBox="0 0 20 20"><path d={GLYPHS[type().mark]} /></svg>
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
