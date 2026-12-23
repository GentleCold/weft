import { createEffect, createMemo, createSignal, For, onSettled, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { sha256 } from "@noble/hashes/sha2.js";
import { hex, utf8 } from "../lib/bytes";
import { createLoad } from "../lib/load";
import { changeTree } from "../lib/changeTree";
import { joinPath } from "../lib/paths";
import type { ChangeTotals, NetChange, Reply } from "../proto";
import { viewerDrawer } from "../state/back";
import { explorer, Read } from "../state/explorer";
import { fileOf, reloadFile } from "../state/files";
import { sessionAsset } from "../state/hub";
import { query } from "../state/sessions";
import { currentPatch, jumpTo, requested, type Viewing } from "../state/ui";
import { t } from "../strings";
import { RangeBar } from "./BranchReview";
import { ChangeTree } from "./ChangeTree";
import { Diff } from "./Diff";
import { findState } from "./FindBar";
import { FileIcon, FolderIcon } from "./fileicon";
import { Review } from "./Review";
import { Trail } from "./Tree";
import { BusyDots, Icon, IconButton } from "./ui";
import { useWorkingCopy } from "./workingCopy";

type Git = Extract<Viewing, { kind: "git" }>;
type Patch = Extract<Reply, { kind: "diff" }>;
type List = {
  message?: string;
  head?: string | null;
  files: NetChange[] | null;
  truncated: boolean;
  totals?: ChangeTotals;
};

export function GitViewer(props: { source: Git; pan: (event: PointerEvent) => void; active: boolean }): JSX.Element {
  const source = untrack(() => props.source);
  const { sessionId, commit, range } = source;
  const base = range?.base;
  const state = explorer(sessionId);
  const changes = state.changes;
  const list = createLoad<List>((refresh, signal) =>
    commit ? query(sessionId, { kind: "git_show", commit, base }, "commit", signal) : changes.load(refresh, signal),
    commit ? { active: () => props.active } : { initial: changes.data });
  if (!commit) useWorkingCopy(sessionId, list, { active: () => props.active, key: state.revision });
  const [tree, setTree] = createSignal(false);
  const [split, setSplit] = createSignal(false);
  const [wide, setWide] = createSignal(false);
  const [drawer, setDrawer] = createSignal<boolean>();
  const [selected, setSelected] = createSignal(source.path);
  type Marks = Map<string, { digest: string; revision?: string }>;
  const [reviewed, setReviewed] = createSignal<Marks>(new Map());
  const saved = untrack(() => sessionAsset<[string, { digest: string; revision?: string }][]>(
    sessionId, "review", (base ?? "") + "/" + (commit ?? "work")));
  let writes = Promise.resolve();
  let touched = false;
  if (saved) void saved.read().then((record) => { if (record && !touched) setReviewed(new Map(record.meta)); });
  const directory = () => drawer() ?? (wide() && files().length > 1);
  createEffect(() => props.active && !tree() && !wide() && directory(),
    (shown) => shown ? viewerDrawer(dismiss) : undefined);
  const directoryTree = createMemo(() => changeTree(list.data()?.files ?? []));
  const files = () => directoryTree().files;
  // Older daemons may have listed only the thread's subdirectory.
  const totals = () => range && !list.problem() ? list.data()?.totals : undefined;
  const path = createMemo(() => {
    const pick = selected();
    if (pick && (!list.data() || list.data()?.truncated || files().some((file) => file.path === pick))) return pick;
    return files()[0]?.path;
  });
  onSettled(() => currentPatch(source).follow(() => tree() ? undefined : path()));
  const index = createMemo(() => files().findIndex((file) => file.path === path()));
  const adjacent = (delta: number) => files()[index() + delta]?.path;
  let body!: HTMLDivElement;
  const dismiss = () => {
    if (body?.contains(document.activeElement)) body.focus({ preventScroll: true });
    setDrawer(false);
  };
  const choose = (path?: string) => {
    if (!path) return;
    setSelected(path);
    if (!wide()) dismiss();
  };
  const navigate = (e: KeyboardEvent) => {
    if (e.defaultPrevented || e.isComposing || tree()) return;
    if (e.key === "Escape" && directory() && !wide()) {
      e.preventDefault();
      dismiss();
    }
    if (!e.altKey || e.metaKey || e.ctrlKey || e.shiftKey || !["ArrowUp", "ArrowDown"].includes(e.key)) return;
    if (e.target instanceof Element && e.target.closest("input, textarea, [contenteditable]")) return;
    e.preventDefault();
    body.focus({ preventScroll: true });
    choose(adjacent(e.key === "ArrowDown" ? 1 : -1));
  };
  const revisions = createMemo(() => {
    const head = list.data()?.head ?? "";
    return new Map(files().map((f) => [f.path, commit ?? (f.revision && head + "/" + f.revision)]));
  });
  // The directory can contain reviewed patches long since evicted from
  // the reader. Never use the added/removed counts as a content version.
  const checked = createMemo(() => {
    const held = new Map<string, string>();
    if (list.problem() || list.busy()) return held;
    const current = revisions();
    for (const [path, { digest, revision }] of reviewed()) {
      if (revision && revision === current.get(path)) held.set(path, digest);
    }
    return held;
  });
  const mark = (path: string, stamp?: string) => {
    const revision = revisions().get(path);
    touched = true;
    setReviewed((previous) => {
      const next = new Map(previous);
      if (stamp && revision) next.set(path, { digest: stamp, revision });
      else next.delete(path);
      if (saved) writes = writes.then(() => saved.write([...next]));
      return next;
    });
  };
  createEffect(requested, (request) => {
    const next = request?.destination;
    if (request?.tab === source && next?.kind === "git") untrack(() => choose(next.path));
  });
  onSettled(() => {
    const observer = new ResizeObserver(([entry]) => {
      if (!entry.contentRect.width) return;
      const room = entry.contentRect.width >= 720;
      if (room !== wide()) { setWide(room); setDrawer(undefined); }
    });
    observer.observe(body);
    return () => observer.disconnect();
  });
  // Only the visible file and a few neighbours keep their patch data.
  const recent = new Map<string, Read<Patch>>();
  const patch = (path: string) => {
    const held = recent.get(path) ?? new Read((signal) =>
      query(sessionId, { kind: "git_diff", path, commit: commit ?? null, base }, "diff", signal));
    recent.delete(path);
    recent.set(path, held);
    if (recent.size > 4) recent.delete(recent.keys().next().value!);
    return held;
  };
  createEffect(() => props.active && !tree() && files()[index() + 1], (next) => {
    if (!next || document.hidden || next.added === null || next.added + (next.removed ?? 0) > 500) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      const read = patch(next.path);
      if (!read.data) void read.load(false, controller.signal).catch(() => {});
    }, 420);
    return () => { window.clearTimeout(timer); controller.abort(); };
  });
  const open = (file: string, line?: number, revision = commit) => {
    // A working file may already be open on an earlier revision.
    if (!revision && fileOf(sessionId, file, false).status === "ready") reloadFile(sessionId, file);
    jumpTo({ kind: "file", sessionId, path: file, line, commit: revision }, { ...source, path: path() });
  };
  return (
    <>
      <header class="viewer-bar patch-tools" onKeyDown={navigate}>
        <Show when={!tree() && files().length}>
          <button type="button" class="git-toggle" aria-label={t.git.files} title={t.git.files}
            aria-pressed={directory() ? "true" : "false"} onClick={() => setDrawer(!directory())}>
            <Icon name="folder" /><span>{t.git.files}</span>
          </button>
          <IconButton icon="back" label={t.git.previousFile} disabled={!adjacent(-1)} onClick={() => choose(adjacent(-1))} />
          <small class="mono">{index() + 1}/{files().length}</small>
          <IconButton icon="forward" label={t.git.nextFile} disabled={!adjacent(1)} onClick={() => choose(adjacent(1))} />
          <IconButton icon={split() ? "rows" : "columns"} on={split()} label={split() ? t.git.unified : t.git.split}
            onClick={() => setSplit(!split())} />
        </Show>
        <span class="grow" />
        <Show when={commit}>
          <code title={commit}>{commit?.slice(0, 8)}</code>
          <button type="button" class="git-toggle" title={tree() ? t.git.patch : t.git.snapshot}
            aria-label={tree() ? t.git.patch : t.git.snapshot} onClick={() => setTree((visible) => !visible)}>
            <Icon name={tree() ? "rows" : "branch"} /><span>{tree() ? t.git.patch : t.git.snapshot}</span>
          </button>
        </Show>
        <Show when={list.busy()}><BusyDots /></Show>
        <Show when={!commit}>
          <IconButton icon="refresh" label={t.viewer.reload} disabled={list.busy()} onClick={state.refresh} />
        </Show>
      </header>
      <Show when={range && !tree()}>
        <RangeBar id={sessionId} range={range!} totals={totals()} count={files().length} seen={checked().size}
          disabled={list.busy() || !list.data() || !!list.problem() || !!list.data()?.truncated} />
      </Show>
      <Show when={tree() && commit}>{(hash) => <Snapshot active={props.active} sessionId={sessionId} commit={hash()} open={open} />}</Show>
      <div class="patch-browser" ref={body} tabindex={-1} hidden={tree()} onKeyDown={navigate}>
        <Show when={directory()}>
          <Show when={!wide()}><button class="patch-away" type="button" aria-label={t.common.close} onClick={dismiss} /></Show>
          <ChangeTree drawer tree={directoryTree()} select={choose} path={path()} reviewed={checked()} truncated={list.data()?.truncated} />
        </Show>
        <div class="patch-page" data-patch-path={path()}>
          <Show when={list.problem()}>{(error) => <p class="hint problem">{error()} <button class="link" type="button"
            onClick={list.reload}>{t.attach.retry}</button></p>}</Show>
          <Show when={list.data()?.message}>{(message) => (
            <details class="patch-message">
              <summary><Icon name="branch" /><strong>{source.title}</strong><Icon name="chevron" /></summary>
              <pre class="commit-message">{message()}</pre>
            </details>
          )}</Show>
          <Show when={path()} keyed fallback={
            <p class="hint" data-no-find={!list.busy() || undefined}>{list.busy() ? t.chat.loading : t.viewer.noChanges}</p>
          }>
            {(file) => <FilePatch sessionId={sessionId} path={file} commit={commit} read={patch(file)} split={split()}
              active={props.active && !tree()} pan={props.pan} open={open} stamp={checked().get(file)}
              expected={!list.busy() && !list.problem() ? revisions().get(file) : undefined} mark={(stamp) => mark(file, stamp)} />}
          </Show>
        </div>
      </div>
      <Review source={source} active={props.active && !tree()} path={path()} returnTo={choose} />
    </>
  );
}

function FilePatch(props: {
  sessionId: string; path: string; commit?: string; read: Read<Patch>; split: boolean; active: boolean;
  pan: (event: PointerEvent) => void; expected?: string; stamp?: string; mark: (stamp?: string) => void;
  open: (path: string, line?: number, revision?: string) => void;
}): JSX.Element {
  const { sessionId, path, commit, read } = untrack(() => ({
    sessionId: props.sessionId, path: props.path, commit: props.commit, read: props.read,
  }));
  const find = findState();
  const viewport = {};
  const load = createLoad(read.load, { initial: read.data, active: commit ? () => props.active : undefined });
  // A reviewed file can outlive the patch cache. Keep just the digest of
  // what was reviewed, and verify it whenever the patch is read again.
  const stamp = (diff: Patch) => hex(sha256(utf8.encode(diff.patch)));
  const current = createMemo(() => {
    const diff = load.data();
    if (!diff || load.busy() || load.problem()) return false;
    const revision = commit ?? (diff.revision && (diff.parent ?? "") + "/" + diff.revision);
    return !!revision && props.expected === revision;
  });
  const valid = createMemo(() => {
    const diff = load.data();
    if (!props.stamp) return false;
    if (!diff || !current()) return undefined;
    return !!diff.patch && !diff.truncated && stamp(diff) === props.stamp;
  });
  createEffect(() => props.stamp && valid() === false, (stale) => { if (stale) props.mark(); });
  if (!commit) {
    const state = explorer(sessionId);
    useWorkingCopy(sessionId, load, { active: () => props.active, key: state.revision });
    // A neighbour may have been prefetched before the list refreshed.
    createEffect(() => props.expected, (expected) => {
      if (expected && untrack(() => props.active && load.data() && !load.busy() && !current())) load.reload();
    });
  }
  // Preserve the expanded rows across an identical working-copy refresh.
  // A different revision owns a new blob read and new navigation requests.
  const snapshot = createMemo<Patch | undefined>((previous) => {
    const next = load.data();
    return next && previous && next.patch === previous.patch && next.parent === previous.parent &&
      next.revision === previous.revision && next.root === previous.root && next.deleted === previous.deleted &&
      next.truncated === previous.truncated ? previous : next;
  });
  // A refreshed block above the viewport can lose its measured height.
  // Remember the visible source line relative to the reader, with the
  // pixel offset as a fallback if that line leaves the patch.
  let room!: HTMLDivElement;
  let top = 0;
  let anchor: { selector: string; offset: number } | undefined;
  const remember = () => {
    if (!room.clientHeight) return;
    top = room.scrollTop;
    anchor = undefined;
    const lines = room.querySelector(".diff-lines")?.children;
    if (!top || !lines?.length) return;
    const edge = room.getBoundingClientRect().top;
    const header = room.querySelector("figcaption")?.getBoundingClientRect().bottom ?? edge;
    let lo = 0, hi = lines.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (lines[mid].getBoundingClientRect().bottom <= header) lo = mid + 1;
      else hi = mid;
    }
    const row = lines[lo];
    const cell = row?.matches(".diff-line") ? row : row?.querySelector("[data-after], [data-before]");
    if (!cell) return;
    const side = cell.hasAttribute("data-after") ? "after" : "before";
    const number = cell.getAttribute("data-" + side);
    if (number) anchor = {
      selector: `.diff-line[data-${side}="${number}"]`,
      offset: cell.getBoundingClientRect().top - edge,
    };
  };
  createEffect(() => props.active && snapshot(), (diff) => {
    if (diff && top) queueMicrotask(() => {
      if (!room.clientHeight) return;
      const line = anchor && room.querySelector(anchor.selector);
      if (anchor && line) {
        room.scrollTop += line.getBoundingClientRect().top - room.getBoundingClientRect().top - anchor.offset;
      } else room.scrollTop = top;
    });
  });
  const open = (line?: number, before = false) => {
    const diff = snapshot();
    if (!diff || before && !diff.parent) return;
    const revision = before ? diff.parent! : commit;
    props.open(revision ? path : joinPath(diff.root, path), line, revision);
  };
  return (
    <div class="dock-scroll viewer-diffs" ref={room} onScroll={remember}
      onPointerDown={props.pan} tabindex="0" aria-label={t.viewer.pan}>
      <Show when={load.problem()}>{(error) => <p class="hint problem" data-no-find>{error()}
        <button class="link" type="button" onClick={load.reload}>{t.attach.retry}</button>
      </p>}</Show>
      <Show when={snapshot()} keyed fallback={!load.problem() && <p class="hint"><BusyDots /> {path}</p>}>
        {(diff) => <>
          <Show when={diff.truncated}><p class="hint">{t.git.clipped}</p></Show>
          <Show when={diff.patch || diff.truncated} fallback={<p class="hint" data-no-find>{t.git.changedOnly}</p>}>
            <Diff find={find} viewport={viewport} diff={{ path, patch: diff.patch }} split={props.split}
              onOpen={() => open(undefined, diff.deleted)}
              git={{ sessionId, path, commit, diff, open: props.open }} active={props.active}
              onLine={open} reviewed={valid()}
              mark={diff.truncated || !diff.patch || !current() ? undefined
                : () => props.mark(valid() ? undefined : stamp(diff))} />
          </Show>
        </>}
      </Show>
    </div>
  );
}

function Snapshot(props: { active: boolean; sessionId: string; commit: string; open: (path: string) => void }): JSX.Element {
  let path = "";
  const dir = createLoad((_, signal) =>
    query(props.sessionId, { kind: "git_tree", commit: props.commit, path }, "dir", signal),
    { active: () => props.active });
  const [filter, setFilter] = createSignal("");
  const entries = createMemo(() => {
    const needle = filter().trim().toLowerCase();
    return dir.data()?.entries.filter((entry) => entry.name.toLowerCase().includes(needle));
  });
  const browse = (next: string) => { path = next; setFilter(""); dir.reload(); };
  return (
    <div class="dock-scroll snapshot">
      <label class="tree-filter">
        <Icon name="search" />
        <input type="search" aria-label={t.panel.filterDir} placeholder={t.panel.filterDir} value={filter()}
          onInput={(event) => setFilter(event.currentTarget.value)} />
      </label>
      <Show when={dir.busy()}><p class="hint"><BusyDots /></p></Show>
      <Show when={dir.problem()}><p class="hint problem">{dir.problem()}</p></Show>
      <Show when={dir.data()}>{(current) => (
        <>
          <header class="viewer-bar">
            <IconButton icon="up" label={t.panel.parentDir} disabled={!current().path}
              onClick={() => browse(current().path.split("/").slice(0, -1).join("/"))} />
            <Trail path={"/" + current().path} navigate={(next) => browse(next.slice(1))} />
          </header>
          <Show when={current().truncated}><p class="hint">{t.panel.dirLimit}</p></Show>
          <For each={entries()} keyed={(file) => file.name}
            fallback={<p class="hint">{filter().trim() ? t.git.noMatches : t.git.emptyTree}</p>}>
            {(file) => (
              <button type="button" class="row-line" onClick={() => {
                const next = joinPath(current().path, file().name);
                if (file().dir) browse(next);
                else props.open(next);
              }}>
                <Show when={file().dir} fallback={<FileIcon path={file().name} />}><FolderIcon /></Show>
                <bdi class="row-name">{file().name}</bdi>
              </button>
            )}
          </For>
        </>
      )}</Show>
    </div>
  );
}
