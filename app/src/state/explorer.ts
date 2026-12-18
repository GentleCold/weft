// Small read-through cache. Share a speculative request with the panel
// that opens it. A reload always goes to the daemon.
import { createSignal, untrack } from "solid-js";

import { SharedRead } from "../lib/load";
import type { Reply } from "../proto";
import { sessionAsset, sessionOf } from "./hub";
import { content, DaemonError, query, reachable } from "./sessions";

type Directory = Extract<Reply, { kind: "dir" }>;
export class Read<T> {
  data?: T;
  private pending?: SharedRead<T>;
  private at = 0;
  private cached = createSignal<T | undefined>(undefined);
  preview = this.cached[0];
  constructor(private fetch: (signal: AbortSignal, prior: T | undefined, show: (value?: T) => void) => Promise<T>) {}

  load = (fresh = true, signal?: AbortSignal): Promise<T> => {
    if (this.pending && !this.pending.aborted) return this.pending.follow(signal);
    if (!fresh && this.data && performance.now() - this.at < 3000) return Promise.resolve(this.data);
    const read = this.pending = new SharedRead(async (cancel) => {
      const data = await this.fetch(cancel, this.data, (value) => {
        if (!cancel.aborted) this.cached[1](() => value);
      });
      cancel.throwIfAborted();
      this.at = performance.now();
      return this.data = data;
    }, () => { if (this.pending === read) this.pending = undefined; });
    return read.follow(signal);
  };
}

export class Explorer {
  path = ".";
  expanded = new Set<string>();
  history = "HEAD";
  target?: string;
  limit = 30;
  treeTop = 0;
  filter = "";
  pages = new Map<string, number>();
  gitTop = 0;
  private dirs = new Map<string, Read<Directory>>();
  constructor(readonly id: string, readonly run?: string) {}

  directory(path: string) {
    const read = this.dirs.get(path) ?? new Read<Directory>(async (signal, prior, show) => {
      const cache = sessionAsset<Directory>(this.id, "dir", path);
      const saved = prior ?? (await cache?.read())?.meta;
      signal.throwIfAborted();
      if (saved) show(saved);
      try {
        const result = await query(this.id, { kind: "list_dir", path, known: saved?.digest }, "dir", signal);
        signal.throwIfAborted();
        if (saved?.digest && saved.digest === result.digest) return saved;
        void cache?.write(result);
        return result;
      } catch (error) {
        if (error instanceof DaemonError) {
          show(undefined);
          void cache?.drop();
        }
        throw error;
      }
    });
    this.dirs.delete(path);
    this.dirs.set(path, read);
    if (this.dirs.size > 12) this.dirs.delete(this.dirs.keys().next().value!);
    return read;
  }

  // One explicit refresh updates the panel, open patch and review marks.
  private git = createSignal(0);
  revision = this.git[0];
  refresh = () => { this.git[1]((n) => n + 1); };

  changes = new Read((signal) => query(this.id, { kind: "net_changes" }, "net_changes", signal));
  private commits?: Read<Extract<Reply, { kind: "git" }>>;

  log(history = this.history, limit = this.limit, target = this.target) {
    if (this.commits && this.history === history && this.limit === limit && target === this.target) return this.commits;
    this.target = target;
    this.history = history;
    this.limit = limit;
    const request = { kind: "git_status", reference: history, limit, target } as const;
    return this.commits = new Read((signal) => query(this.id, request, "git", signal));
  }
}

// Do not retain project data after the last warm session view is released.
const kept = new WeakMap<object, Explorer>();
export function explorer(id: string): Explorer {
  const session = untrack(() => content.views[id]);
  const state = session && kept.get(session);
  const run = untrack(() => sessionOf(id)?.run_id);
  if (state && state.run === run) return state;
  const next = new Explorer(id, run);
  if (session) kept.set(session, next);
  return next;
}

export function preparePanel(id: string, tab: string) {
  if (!reachable(id) || document.hidden) return;
  const state = explorer(id);
  const warm = <T>(read: Read<T>) => { void read.load(false).catch(() => {}); };
  if (tab === "tree") warm(state.directory(state.path));
  if (tab === "git") {
    warm(state.changes);
    warm(state.log());
  }
}
