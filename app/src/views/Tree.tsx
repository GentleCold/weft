import { createEffect, createMemo, createSignal, For, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { compactBytes } from "../lib/format";
import { createLoad } from "../lib/load";
import { briefPath, isImagePath, joinPath, pathTrail } from "../lib/paths";
import type { DirEntry } from "../proto";
import { explorer, type Explorer } from "../state/explorer";
import { content, reachable } from "../state/sessions";
import { view, viewing, viewTogether } from "../state/ui";
import { t } from "../strings";
import { FileIcon, FolderIcon } from "./fileicon";
import { organize } from "./organize";
import { BusyDots, Icon, IconButton } from "./ui";

const internal = new Set([".git", ".weft", "node_modules", "venv", ".venv", "__pycache__"]);
const PAGE = 120;

export function Trail(props: { path: string; navigate: (path: string) => void }): JSX.Element {
  let bar!: HTMLElement;
  const steps = createMemo(() => pathTrail(props.path));
  const [expanded, expand] = createSignal(false);
  const [folded, fold] = createSignal(0);
  createEffect(steps, () => {
    expand(false);
    const items = [...bar.querySelectorAll<HTMLElement>(".trail-step")];
    const measure = () => {
      const width = bar.clientWidth;
      if (!width || !items.length) return;
      let used = 0;
      let first = items.length;
      while (first > 0) {
        used += items[first - 1].offsetWidth;
        if (used + (first > 1 ? 36 : 0) > width) break;
        first--;
      }
      fold(Math.min(first, items.length - 1));
    };
    const observer = new ResizeObserver(measure);
    observer.observe(bar);
    measure();
    return () => observer.disconnect();
  });
  return (
    <nav class={{ "tree-trail mono": true, expanded: expanded() }} ref={bar} aria-label={t.panel.path} title={props.path}>
      <Show when={folded() > 0}>
        <button type="button" class="trail-more" aria-label={t.panel.parents}
          aria-expanded={expanded() ? "true" : "false"} onClick={() => expand(!expanded())}>
          <Show when={expanded()} fallback="…"><Icon name="fold" /></Show>
        </button>
      </Show>
      <For each={steps()} keyed={(step) => step.path}>{(step, index) => (
        <button type="button" class={{ "trail-step": true, omitted: !expanded() && index() < folded() }}
          title={step().path} aria-current={index() === steps().length - 1 ? "location" : undefined}
          onClick={() => props.navigate(step().path)}>{step().name}</button>
      )}</For>
    </nav>
  );
}

function toggled(held: ReadonlySet<string>, path: string) {
  const next = new Set(held);
  if (!next.delete(path)) next.add(path);
  return next;
}

interface TreeState {
  selection: () => ReadonlySet<string> | undefined;
  choose: (path?: string) => void;
  store: Explorer;
  navigate: (path: string) => void;
  expanded: () => ReadonlySet<string>;
  toggle: (path: string) => void;
  filter: () => string;
  refresh: () => number;
  depth: number;
  path: string;
}

export function Tree(props: { sessionId: string }): JSX.Element {
  const store = explorer(untrack(() => props.sessionId));
  const [path, setPath] = createSignal(store.path);
  const [selection, select] = createSignal<ReadonlySet<string>>();
  const choose = (file?: string) => select((files) => file === undefined
    ? files ? undefined : new Set<string>() : toggled(files ?? new Set(), file));
  const [expanded, setExpanded] = createSignal(store.expanded);
  const [filter, changeFilter] = createSignal(store.filter);
  const setFilter = (value: string) => changeFilter(store.filter = value);
  const [revision, refresh] = createSignal(0);
  let root!: HTMLDivElement;
  const navigate = (path: string) => {
    store.path = path;
    setPath(path);
    setFilter("");
    root.parentElement!.scrollTop = store.treeTop = 0;
  };
  const toggle = (path: string) => setExpanded(store.expanded = toggled(store.expanded, path));
  const collapse = () => setExpanded(store.expanded = new Set());
  createEffect(() => reachable(store.id) && content.views[store.id]?.state, (state, previous) => {
    if (previous !== undefined && (state === "idle" || state === "error")) refresh((n) => n + 1);
  });
  return (
    <div class="tree" ref={root}>
      <Show when={path()} keyed>{(dir) => (
        <TreeDir store={store} depth={0} path={dir} navigate={navigate} expanded={expanded} toggle={toggle}
          selection={selection} choose={choose}
          refresh={revision} update={() => refresh((n) => n + 1)} filter={filter} setFilter={setFilter} collapse={collapse} />
      )}</Show>
    </div>
  );
}

function TreeDir(props: TreeState & {
  update?: () => void; setFilter?: (value: string) => void; collapse?: () => void;
}): JSX.Element {
  const { depth, path, store } = untrack(() => ({ depth: props.depth, path: props.path, store: props.store }));
  const root = depth === 0;
  const read = store.directory(path);
  let revision = untrack(props.refresh);
  const listing = createLoad((_, signal) => {
    const next = untrack(props.refresh);
    const pending = read.load(revision !== next, signal);
    revision = next;
    return pending;
  }, { initial: read.data });
  const displayed = () => listing.data() ?? read.preview();
  const location = () => displayed()?.path ?? path;
  const parent = () => pathTrail(location()).at(-2)?.path;
  const child = (entry: DirEntry) => joinPath(location(), entry.name);
  const [limit, setLimit] = createSignal(store.pages.get(path) ?? PAGE);
  const more = () => {
    const next = limit() + PAGE;
    store.pages.set(path, next);
    setLimit(next);
  };
  createEffect(props.refresh, listing.reload);
  const shown = createMemo(() => {
    const needle = root ? props.filter().trim().toLowerCase() : "";
    return (displayed()?.entries ?? []).filter((entry) => needle
      ? entry.name.toLowerCase().includes(needle) : !(entry.dir && internal.has(entry.name)));
  });
  const enter = (entry: DirEntry) => {
    if (props.selection()) return props.choose(child(entry));
    const siblings = isImagePath(entry.name) ? shown()
      .filter((other) => !other.dir && isImagePath(other.name))
      .map((other) => ({ path: child(other), label: other.name })) : undefined;
    view({ kind: "file", sessionId: store.id, path: child(entry), siblings });
  };
  const active = createMemo(() => {
    const now = viewing();
    return now?.kind === "file" && !now.commit && now.sessionId === store.id ? now.path : undefined;
  });
  const inset = Math.min(9, depth) * 14;
  return (
    <>
      <Show when={root}>
        <header class="tree-nav">
          <div class="tree-actions">
            <IconButton icon="up" label={t.panel.parentDir} disabled={!parent()} onClick={() => props.navigate(parent()!)} />
            <IconButton icon="home" label={t.panel.homeDir} onClick={() => props.navigate("~")} />
            <IconButton icon="folder" label={t.panel.workDir} on={path === "."} onClick={() => props.navigate(".")} />
            <span class="grow" />
            <IconButton icon="gather" label={t.thread.organizeFiles} on={!!props.selection()} onClick={() => props.choose()} />
            <IconButton icon="fold" label={t.panel.collapse} disabled={!props.expanded().size} onClick={props.collapse!} />
            <IconButton icon="refresh" label={t.viewer.reload} disabled={listing.busy()} onClick={props.update!} />
          </div>
          <Trail path={location()} navigate={props.navigate} />
          <label class="tree-filter">
            <Icon name="search" />
            <input type="search" aria-label={t.panel.filterDir} placeholder={t.panel.filterDir} value={props.filter()}
              onInput={(e) => props.setFilter?.(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape" && props.filter()) { e.stopPropagation(); props.setFilter?.(""); }
                if (e.key !== "Enter" || e.isComposing || !props.filter().trim()) return;
                const first = shown()[0];
                if (first) first.dir ? props.navigate(child(first)) : enter(first);
              }} />
            <Show when={listing.busy() && !displayed()} fallback={<small>{shown().length}</small>}><BusyDots /></Show>
          </label>
          <Show when={props.selection()}>{(files) =>
            <SelectedFiles id={store.id} files={files()} choose={props.choose} />}
          </Show>
        </header>
      </Show>
      <div class={{ "tree-kids": true, root }} style={{ "--guide": (inset + 1) + "px", "--inset": inset + 8 + "px" }}>
        <Show when={listing.problem()}>{(error) => <p role="status" class="tree-note problem">
          {error()} <button class="link" type="button" onClick={listing.reload}>{t.attach.retry}</button>
        </p>}</Show>
        <Show when={displayed()} fallback={!root && !listing.problem() && <div class="tree-note"><BusyDots /></div>}>
          <For each={shown().slice(0, limit())} keyed={(entry) => entry.name} fallback={
            <p class="tree-note">{root && props.filter() ? t.git.noMatches : t.panel.emptyDir}</p>
          }>{(entry) => {
            const full = () => child(entry());
            const open = () => props.expanded().has(full());
            const chosen = () => props.selection()?.has(full());
            return (
              <Show when={entry().dir} fallback={
                <button type="button" class={{ "tree-row": true, on: chosen() ?? active() === full() }} title={entry().name}
                  aria-pressed={chosen() === undefined ? undefined : chosen() ? "true" : "false"} onClick={() => enter(entry())}>
                  <span class={{ "tree-gap": true, tick: !!props.selection() }}>
                    <Show when={chosen()}><Icon name="check" /></Show>
                  </span>
                  <FileIcon path={entry().name} />
                  <bdi class="row-name">{entry().name}</bdi>
                  <span class="muted row-note">{compactBytes(entry().size)}</span>
                </button>
              }>
                <div class="tree-folder">
                  <button type="button" class={{ "tree-row": true, open: open() }} title={entry().name}
                    aria-expanded={open() ? "true" : "false"} onClick={() => props.toggle(full())}
                    onKeyDown={(e) => {
                      if (e.key === "ArrowRight" && !open() || e.key === "ArrowLeft" && open()) {
                        e.preventDefault(); props.toggle(full());
                      }
                    }}>
                    <Icon name="chevron" /><FolderIcon open={open()} /><bdi class="row-name">{entry().name}</bdi>
                  </button>
                  <IconButton icon="enterFolder" label={t.panel.enterDir(entry().name)} onClick={() => props.navigate(full())} />
                </div>
                <Show when={open()}>
                  <TreeDir {...props} path={full()} depth={depth + 1} />
                </Show>
              </Show>
            );
          }}</For>
          <Show when={limit() < shown().length}>
            <button type="button" class="tree-more link" onClick={more}>
              {t.panel.moreEntries(shown().length - limit())}
            </button>
          </Show>
          <Show when={displayed()?.truncated}><p class="tree-note">{t.panel.dirLimit}</p></Show>
        </Show>
      </div>
    </>
  );
}

function SelectedFiles(props: { id: string; files: ReadonlySet<string>; choose: (path?: string) => void }) {
  const [blocked, warn] = createSignal(false);
  const prepare = () => {
    if (organize(props.id, props.files)) props.choose();
    else warn(true);
  };
  const compare = () => {
    viewTogether(props.id, Array.from(props.files, (path) => ({ path })));
    props.choose();
  };
  return <section class="tree-selection">
    <div class="tree-actions">
      <span class="grow" aria-live="polite">{t.thread.selectedFiles(props.files.size)}</span>
      <Show when={props.files.size >= 2 && props.files.size <= 4}>
        <button type="button" class="link" onClick={compare}>{t.viewer.together}</button>
      </Show>
      <Show when={props.files.size}>
        <button type="button" class="link" title={t.thread.organizeTip} onClick={prepare}>{t.thread.organize}</button>
      </Show>
      <IconButton icon="close" label={t.common.cancel} onClick={() => props.choose()} />
    </div>
    <Show when={blocked()}><p class="problem" role="alert">{t.thread.noInput}</p></Show>
    <div class="tree-sources">
      <For each={Array.from(props.files)}>{(file) =>
        <button type="button" title={file} onClick={() => props.choose(file)}>
          <bdi class="mono">{briefPath(file)}</bdi><Icon name="close" />
        </button>}
      </For>
    </div>
  </section>;
}
