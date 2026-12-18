import { createEffect, createMemo, createSignal, For, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { changeTree, type ChangeRow } from "../lib/changeTree";
import { t } from "../strings";
import { Delta } from "./Diff";
import { FileIcon, FolderIcon } from "./fileicon";
import { Icon, IconButton } from "./ui";
import { WindowRows } from "./WindowRows";

/** The working copy, commits and branch comparisons share this navigator. */
export function ChangeTree(props: {
  tree: ReturnType<typeof changeTree>;
  select: (path: string) => void;
  path?: string;
  reviewed?: ReadonlyMap<string, string>;
  drawer?: boolean;
  truncated?: boolean;
}) {
  let list!: HTMLDivElement;
  const [filter, setFilter] = createSignal("");
  const [closed, fold] = createSignal(new Set<string>());
  const needle = () => filter().trim().toLowerCase();
  const filtered = createMemo(() => needle()
    ? changeTree(props.tree.files.filter((file) => file.path.toLowerCase().includes(needle())))
    : props.tree);
  const dirs = createMemo(() => filtered().rows.filter((row) => !row.file));
  const collapsed = () => dirs().some((row) => closed().has(row.path));
  const visible = createMemo(() => {
    const hidden = closed();
    if (!hidden.size) return filtered().rows;
    let depth = Infinity;
    return filtered().rows.filter((row) => {
      if (row.depth > depth) return false;
      depth = !row.file && hidden.has(row.path) ? row.depth : Infinity;
      return true;
    });
  });
  const chosen = createMemo(() => props.path ? visible().findIndex((row) => row.path === props.path) : -1);
  const toggle = (path: string) => fold((prior) => {
    const next = new Set(prior);
    if (!next.delete(path)) next.add(path);
    return next;
  });

  // Keyboard navigation and review links can enter a folded directory.
  // Keep intentional folds until the reader actually changes files.
  createEffect(() => props.path, (path) => {
    if (!path) return;
    if (!path.toLowerCase().includes(untrack(needle))) setFilter("");
    fold((old) => old.size ? new Set([...old].filter((dir) => !path.startsWith(dir))) : old);
  });
  createEffect(chosen, (index) => {
    if (index < 0) return;
    const frame = requestAnimationFrame(() => {
      const row = list.querySelector<HTMLElement>("[aria-current]");
      if (!row) return;
      const box = row.getBoundingClientRect();
      const bounds = list.getBoundingClientRect();
      if (box.top < bounds.top) list.scrollTop -= bounds.top - box.top;
      else if (box.bottom > bounds.bottom) list.scrollTop += box.bottom - bounds.bottom;
    });
    return () => cancelAnimationFrame(frame);
  });
  const rows = (items: () => ChangeRow[]): JSX.Element => <For each={items()} keyed={(row) => row.path}>{(row) => {
    const path = () => row().path;
    const file = () => row().file;
    const open = () => !closed().has(path());
    const seen = () => props.reviewed?.has(path());
    const select = () => file() ? props.select(path()) : toggle(path());
    return (
      <button type="button" class={{ "row-line": true, folder: !file() }} title={path()}
        style={{ "--level": Math.min(7, row().depth) }}
        aria-expanded={file() ? undefined : open() ? "true" : "false"}
        aria-current={file() && props.path === path() ? "true" : undefined}
        aria-label={seen() ? path() + " · " + t.git.viewed : path()} onClick={select}>
        <Show when={file()} fallback={<><Icon name="chevron" /><FolderIcon open={open()} /></>}>
          <FileIcon path={path()} />
        </Show>
        <bdi class="row-name">{row().name}</bdi>
        <Show when={file()} fallback={<small>{row().count}</small>}>{(entry) =>
          <>
            <Show when={seen()}><Icon name="check" /></Show>
            <Show when={entry().added || entry().removed} fallback={
              <small class={entry().untracked ? "plus" : ""}>{entry().untracked ? "+" : "~"}</small>
            }>
              <Delta added={entry().added ?? 0} removed={entry().removed ?? 0} />
            </Show>
          </>}
        </Show>
      </button>
    );
  }}</For>;
  return (
    <nav class={{ "change-tree": true, "patch-files": !!props.drawer }} aria-label={t.git.files}>
      <Show when={props.drawer || props.tree.files.length > 5 || filter()}>
        <header>
          <label class="tree-filter">
            <Icon name="search" />
            <input type="search" placeholder={t.git.filter} aria-label={t.git.filter} value={filter()}
              onInput={(e) => { setFilter(e.currentTarget.value); fold(new Set<string>()); list.scrollTop = 0; }}
              onKeyDown={(e) => {
                if (e.key === "Escape" && filter()) {
                  e.stopPropagation();
                  e.preventDefault();
                  setFilter("");
                }
                if (e.key === "Enter" && !e.isComposing && filtered().files.length) props.select(filtered().files[0].path);
              }} />
            <Show when={needle()}><small>{filtered().files.length}</small></Show>
          </label>
          <Show when={dirs().length}>
            <IconButton icon={collapsed() ? "expand" : "fold"} label={collapsed() ? t.panel.expand : t.panel.collapse}
              onClick={() => fold(new Set(collapsed() ? [] : dirs().map((row) => row.path)))} />
          </Show>
        </header>
      </Show>
      <Show when={props.truncated}><p class="hint">{t.panel.truncated}</p></Show>
      <div class="change-rows" ref={list}>
        <Show when={visible().length} fallback={<p class="hint">{t.git.noMatches}</p>}>
          <WindowRows items={visible()} chosen={chosen()} scroller=".change-rows" render={rows} />
        </Show>
      </div>
    </nav>
  );
}
