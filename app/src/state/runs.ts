// The Hub knows the current location only. Older locations come directly
// from the machine, and a late reply must never redirect a relative link.
import { createEffect } from "solid-js";

import { sharedFiles } from "../lib/changes";
import { filePath } from "../lib/paths";
import type { Item, Reply, RunLocation, Session } from "../proto";
import { sessionAsset, sessionOf } from "./hub";
import { content, liveIndex, query, reachable, readTail, setContent } from "./sessions";

export function followRuns(id: string) {
  createEffect(() => {
    const view = content.views[id];
    const run = sessionOf(id)?.run_id;
    if (!view?.loaded || !run || run === id && !view.historyEnd && !sessionOf(id)?.forked_from) return;
    if (view.timeline?.id === run && (!view.runId || view.timeline.runs.at(-1)?.end === view.historyEnd)) return;
    const index = liveIndex(id);
    if (!index?.owner) return;
    const end = view.runId === run ? view.historyEnd : undefined;
    return { index, owner: index.owner, run, end, online: reachable(id) };
  }, (state) => {
    if (!state) return;
    const { index, owner, run, end, online } = state;
    const cancel = new AbortController();
    // Restoring the same run on another machine can relocate every directory.
    const current = () => !cancel.signal.aborted && liveIndex(id) === index && index.owner === owner &&
      sessionOf(id)?.run_id === run;
    let retry: number | undefined;
    let delay = 1000;
    type Locations = Extract<Reply, { kind: "run_history" }>;
    const cache = sessionAsset<Locations>(id, "runs", run);
    const apply = (saved: Locations) => {
      if (!current() || saved.run_id !== run || end !== undefined && (saved.runs.at(-1)?.end ?? 0) !== end) return false;
      setContent((draft) => {
        const view = draft.views[id];
        if (view) view.timeline = { id: run, runs: saved.runs };
      });
      return true;
    };
    const read = async () => {
      if (!current()) return;
      try {
        const result = await query(id, { kind: "run_history" }, "run_history", cancel.signal);
        if (apply(result)) void cache?.write(result);
      } catch {
        if (!current()) return;
        retry = window.setTimeout(read, delay);
        delay = Math.min(delay * 2, 30000);
      }
    };
    void (async () => {
      const found = await cache?.read();
      if (found && apply(found.meta)) return;
      if (online && end) await read();
    })();
    return () => { cancel.abort(); window.clearTimeout(retry); };
  });
}

/** Null means the old base is still loading. Never guess the current
 * directory for an earlier run, even while the locally cached text is up. */
export function locations(id: string) {
  const thread = sessionOf(id);
  const view = content.views[id];
  const run = thread?.run_id;
  const known = view?.timeline;
  const ready = view?.runId === run;
  const runs = known?.id === run ? known?.runs : undefined;
  const boundary = ready ? view?.historyEnd ?? 0 :
    runs ? runs.at(-1)?.end ?? 0 : thread?.forked_from || run !== id ? Infinity : 0;
  const cwd = thread?.cwd;
  const at = (ord: number): RunLocation | null | undefined => {
    if (ord >= boundary) return;
    let start = 0, end = runs?.length ?? 0;
    while (start < end) {
      const mid = (start + end) >>> 1;
      if (runs![mid].end <= ord) start = mid + 1;
      else end = mid;
    }
    return runs?.[start] ?? null;
  };
  const base = (ord: number) => {
    const old = at(ord);
    return old === null || old?.cwd === "" ? null : old?.cwd ?? cwd;
  };
  const path = (ord: number, value: string) => {
    const old = at(ord);
    return old === null || old?.cwd === "" ? "" : filePath(old?.cwd, value);
  };
  return { runs, at, base, path };
}

export function filesFrom(id: string, pictures = false, earlier: Item[] = []) {
  const { base } = locations(id);
  return readTail(id, (items) => sharedFiles(earlier.length ? earlier.concat(items) : items, pictures, base));
}

export function boundaries(thread: Session, cli: RunLocation["cli"]) {
  const { runs } = locations(thread.id);
  const markers = new Map<number, RunLocation>();
  if (runs?.length) {
    let first = 0;
    for (const part of runs) {
      markers.set(first, part);
      first = part.end;
    }
    markers.set(first, { end: Infinity, cli, cwd: thread.cwd, root: thread.cwd,
      model: thread.model, worktree: thread.worktree });
  }
  return markers;
}
