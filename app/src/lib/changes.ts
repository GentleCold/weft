// What a session's items say about files: the edits tools made and the files
// the agent pointed the user at.

import type { FileDiff, Item } from "../proto";
import { diffCounts } from "./diff";
import { isImagePath, localPath } from "./paths";

/** Keep the transcript intact. Filter only the review UI, including mixed
 *  tool calls where some of the files already have a Git diff. */
export function visibleEdits<T extends Item>(items: readonly T[], allowed: ReadonlySet<string>): T[] {
  const visible: T[] = [];
  for (const item of items) {
    const { body } = item;
    if (body.kind !== "tool" || !body.diffs.length) {
      visible.push(item);
      continue;
    }
    const diffs = body.diffs.filter((diff) => allowed.has(diff.path));
    if (diffs.length === body.diffs.length) visible.push(item);
    else if (diffs.length || body.tool !== "edit" || body.status === "failed") {
      const summary = body.tool === "edit" && body.status !== "failed"
        ? { title: diffs.map((file) => file.path).join(", "), detail: "", output: "" }
        : {};
      visible.push({ ...item, body: { ...body, ...summary, diffs } });
    }
  }
  return visible;
}

/** One file and every edit made to it, oldest first. */
export interface FileChange {
  path: string;
  diffs: FileDiff[];
  added: number;
  removed: number;
}

/** Keep the order of first touch, and all patches in application order. */
export function fileChanges(diffs: readonly FileDiff[]): FileChange[] {
  const byPath = new Map<string, FileChange>();
  for (const diff of diffs) {
    let change = byPath.get(diff.path);
    if (!change) byPath.set(diff.path, (change = { path: diff.path, diffs: [], added: 0, removed: 0 }));
    const { added, removed } = diffCounts(diff.patch);
    change.diffs.push(diff);
    change.added += added;
    change.removed += removed;
  }
  return [...byPath.values()];
}

/** The edits of each finished turn in `items`, keyed by the position in the
 *  session of the turn's last item. `items` follow each other and begin where
 *  a turn does. The last turn counts as finished when `settled` says so. */
export function changesByTurn(items: readonly Item[], settled: boolean): Map<number, FileChange[]> {
  const turns = new Map<number, FileChange[]>();
  let start = 0;
  const close = (end: number) => {
    const changes = fileChanges(items.slice(start, end).flatMap(({ body }) =>
      body.kind === "tool" && body.status === "done" ? body.diffs : []));
    if (changes.length > 0) turns.set(items[end - 1].ord, changes);
    start = end;
  };
  items.forEach((item, at) => {
    if (!item.parent && item.body.kind === "user" && at > start) close(at);
  });
  if (settled && items.length > start) close(items.length);
  return turns;
}

/** A file the agent handed over in a message. */
export interface SharedFile {
  path: string;
  /** What the agent called it. */
  label: string;
  image: boolean;
}

const LINK = /(!?)\[([^\]\n]*)\]\(<?([^)\s>]+)>?(?:\s+"[^"]*")?\)/g;

/** The local images and files linked from the agent messages in `items`,
 *  newest first, each path once. */
export function sharedFiles(items: readonly Item[], includeSentImages = false): SharedFile[] {
  const seen = new Map<string, SharedFile>();
  for (const item of items) {
    if (includeSentImages && item.body.kind === "user") {
      for (const file of item.body.attachments) {
        if (!file.mime.startsWith("image/")) continue;
        seen.delete(file.path);
        seen.set(file.path, { path: file.path, label: file.name, image: true });
      }
    }
    if (item.body.kind !== "agent") continue;
    for (const [, bang, label, href] of item.body.text.matchAll(LINK)) {
      const path = localPath(href);
      if (!path) continue;
      seen.delete(path);
      seen.set(path, { path, label, image: bang === "!" || isImagePath(path) });
    }
  }
  return [...seen.values()].reverse();
}
