// What a session's items say about files: the edits tools made and the files
// the agent pointed the user at.

import { PROMPT_LIMIT, type FileDiff, type FileSelection, type Item, type RunLocation } from "../proto";
import { utf8 } from "./bytes";
import { diffCounts } from "./diff";
import { filePath, isImagePath, placeOf } from "./paths";
import { handovers } from "./markdownSource";

export { visibleStep } from "./steps";

/** One file and every edit made to it, oldest first. */
export interface FileChange {
  path: string;
  diffs: FileDiff[];
  added: number;
  removed: number;
}

// The daemon reserves 4096 bytes beyond PROMPT_LIMIT for the envelope.
// Each validated path fits alone, including after JSON escaping.
export function* editBatches(files: readonly string[]) {
  let start = 0, bytes = 1;
  for (const [i, path] of files.entries()) {
    const size = utf8.encode(JSON.stringify(path)).length + 1;
    if (i - start === 2000 || bytes + size > PROMPT_LIMIT) {
      yield files.slice(start, i);
      start = i;
      bytes = 1;
    }
    bytes += size;
  }
  if (start < files.length) yield files.slice(start);
}

/** Read in transcript order, including late child edits. The daemon needs
 * each original spelling once per checkout. The viewer needs every patch. */
export function threadEdits(
  items: readonly Item[], at: (ord: number) => RunLocation | null | undefined, cwd: string,
) {
  const names = new Map<number, Set<string>>();
  const patches: { end: number; base?: string; diff: FileDiff }[] = [];
  for (const { ord, body } of items) {
    if (body.kind !== "tool" || body.status !== "done" || !body.diffs.length) continue;
    const run = at(ord);
    if (run === null || run?.cwd === "") continue;
    const end = run?.end ?? 0;
    for (const diff of body.diffs) {
      const { path } = diff;
      if (!path || path.includes("\0") || utf8.encode(path).length > 4096) continue;
      let files = names.get(end);
      if (!files) names.set(end, files = new Set());
      files.add(path);
      patches.push({ end, base: run?.cwd, diff });
    }
  }
  const paths = Array.from(names, ([end, files]) => [end, Array.from(files)] as const);
  const changes = (allowed: ReadonlyMap<number, Set<string>>) => {
    const byPath = new Map<string, FileChange>();
    for (const { end, base, diff } of patches) {
      if (!allowed.get(end)?.has(diff.path)) continue;
      // An earlier checkout needs an absolute link. A relative link in
      // the current checkout can still refer to that very same file.
      const path = filePath(base, diff.path);
      const key = filePath(cwd, path);
      let file = byPath.get(key);
      if (!file) byPath.set(key, file = { path, diffs: [], added: 0, removed: 0 });
      const { source, patch } = diff;
      const { added, removed } = source ?? diffCounts(patch);
      file.diffs.push({ path: file.path, patch, source: source && { ...source } });
      file.added += added;
      file.removed += removed;
    }
    return Array.from(byPath.values());
  };
  return { paths, changes };
}

export type FileSlot = FileSelection["slots"][number];

export const slotKey = (slot: FileSlot) => slot.join(":");

/** A file the agent handed over in a message. */
export interface SharedFile {
  slot: FileSlot;
  path: string;
  /** An upload keeps its download name even if the agent adds a caption. */
  name?: string;
  /** What the agent called it. */
  label: string;
  image: boolean;
}

export interface SharedDiagram {
  slot: FileSlot;
  id: string;
  message: string;
  source: string;
  title: string;
  name: string;
}

const indexed = new WeakMap<Item, { seq: number } & ReturnType<typeof handovers>>();

// Code references stay clickable in prose but are not file handovers.
const lineLabel = /^#?L\d+(?:C\d+)?(?:[-–]L?\d+(?:C\d+)?)?$/i;

/** Files groups the newest reply first, preserving the author's order in
 * each reply. The conversation gallery follows the transcript, including
 * the user's pictures. Each path occurs once at its latest mention. */
export function sharedFiles(items: readonly Item[], gallery = false,
  base?: (ord: number) => string | undefined | null) {
  const figures = new Map<string, SharedDiagram>();
  const originals: { id: string; at: number; size: number }[] = [];
  const seen = new Map<string, SharedFile>();
  const names = new Map<string, string>();
  for (const item of items) {
    if (item.body.kind === "user") {
      for (const [i, file] of item.body.attachments.entries()) {
        const { path, name } = file;
        names.set(path, name);
        if (!gallery || !file.mime.startsWith("image/")) continue;
        seen.delete(path);
        seen.set(path, { slot: [item.ord, item.seq, i], path, name, label: name, image: true });
      }
    }
    if (item.body.kind !== "agent" || !gallery && !item.body.done) continue;
    // A clipped fence can turn quoted examples into apparent file links.
    if (item.source_bytes) {
      if (!gallery) originals.push({ id: item.id, at: item.at, size: item.source_bytes });
      continue;
    }
    let row = indexed.get(item);
    if (row?.seq !== item.seq) {
      row = { seq: item.seq, ...handovers(item.body.text) };
      indexed.set(item, row);
    }
    const { links, drawings } = row;
    if (!gallery) {
      for (let i = drawings.length - 1; i >= 0; i--) {
        const { source, title } = drawings[i];
        figures.delete(source);
        figures.set(source, {
          slot: [item.ord, item.seq, -i - 1],
          id: `${item.id}:${i}`, message: item.id, source, title, name: `diagram-${item.ord + 1}-${i + 1}.mmd`,
        });
      }
    }
    if (!links.length) continue;
    const cwd = base?.(item.ord);
    if (cwd === null) continue;
    for (let i = 0; i < links.length; i++) {
      const index = gallery ? i : links.length - 1 - i;
      const { path: local, label, image } = links[index];
      if (placeOf(local).line !== undefined || lineLabel.test(local) ||
          (!image && (lineLabel.test(label.trim()) || placeOf(label.trim()).line !== undefined))) continue;
      const path = filePath(cwd, local);
      seen.delete(path);
      seen.set(path, { slot: [item.ord, item.seq, index], path, name: names.get(path), label,
        image: image || isImagePath(path) });
    }
  }
  const files = [...seen.values()];
  return { files: gallery ? files : files.reverse(), drawings: [...figures.values()].reverse(),
    originals: originals.reverse() };
}
