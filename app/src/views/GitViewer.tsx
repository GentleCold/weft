import { createMemo, createSignal, For, onSettled, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { createLoad } from "../lib/load";
import { baseName } from "../lib/paths";
import type { Query } from "../proto";
import { query } from "../state/sessions";
import { symbolAt } from "../lib/symbols";
import { jumpTo, view, viewing } from "../state/ui";
import { t } from "../strings";
import { Diff } from "./Diff";
import { FileIcon, FolderIcon } from "./fileicon";
import { Icon, IconButton } from "./ui";
import { useWorkingCopy } from "./workingCopy";

export function GitViewer(props: {
  sessionId: string; query: Query; pan: (event: PointerEvent) => void; active: boolean;
}): JSX.Element {
  const diff = createLoad(() => query(props.sessionId, props.query, "diff"));
  const commit = () => props.query.kind === "git_show" ? props.query.commit : undefined;
  const [tree, setTree] = createSignal(false);
  const [split, setSplit] = createSignal(false);
  const [directory, setDirectory] = createSignal(false);
  const [filter, setFilter] = createSignal("");
  let patches!: HTMLDivElement;
  const groups = createMemo(() => {
    const matching = filter().trim().toLowerCase();
    const dirs = new Map<string, string[]>();
    for (const { path } of diff.data()?.diffs ?? []) {
      if (!path.toLowerCase().includes(matching)) continue;
      const folder = path.slice(0, Math.max(path.lastIndexOf("/"), 0)) || ".";
      if (!dirs.has(folder)) dirs.set(folder, []);
      dirs.get(folder)!.push(path);
    }
    return Array.from(dirs);
  });
  const locate = (path: string) => {
    const target = Array.from(patches.querySelectorAll<HTMLElement>(".diff")).find((item) => item.dataset.path === path);
    if (target) patches.scrollTop += target.getBoundingClientRect().top - patches.getBoundingClientRect().top;
    if (patches.parentElement!.clientWidth < 720) setDirectory(false);
  };
  if (untrack(commit)) onSettled(diff.reload);
  else useWorkingCopy(untrack(() => props.sessionId), diff, { active: () => props.active });
  const definition = (event: PointerEvent) => {
    if (!(event.ctrlKey || event.metaKey)) return props.pan(event);
    if (event.button !== 0 || event.defaultPrevented) return;
    const text = (event.target as Element).closest<HTMLElement>(".diff-text");
    const row = text?.closest<HTMLElement>(".diff-line");
    const path = row?.closest<HTMLElement>(".diff")?.dataset.path;
    const from = viewing();
    if (!row || !text || !path || from?.kind !== "git") return;
    const before = !row.dataset.after;
    const revision = before ? diff.data()?.parent : commit();
    const line = Number(row.dataset.after || row.dataset.before);
    const symbol = symbolAt(event, text);
    if (!line || !symbol || (before && !revision)) return;
    event.preventDefault();
    jumpTo({ kind: "file", sessionId: props.sessionId, path: revision ? path : diff.data()?.root + "/" + path,
      line, commit: revision ?? undefined, symbol: { ...symbol, line } }, from);
  };
  const open = (path: string, line?: number, before = false) => {
    const revision = before ? diff.data()?.parent : commit();
    if (before && !revision) return;
    const source = revision ? path : `${diff.data()?.root}/${path}`;
    view({ kind: "file", sessionId: props.sessionId, path: source, line, commit: revision ?? undefined });
  };
  return (
    <Show when={!diff.problem() && diff.data()} fallback={<p class="hint">{diff.problem() || t.chat.loading}</p>}>
      {(loaded) => (
        <>
          <header class="viewer-bar patch-tools">
            <Show when={!tree() && loaded().diffs.length}>
              <button type="button" class="git-toggle" aria-pressed={directory() ? "true" : "false"} onClick={() => setDirectory(!directory())}>
                <Icon name="folder" />{t.git.files} · {loaded().diffs.length}
              </button>
              <IconButton icon={split() ? "rows" : "columns"} label={split() ? t.git.unified : t.git.split}
                onClick={() => setSplit(!split())} />
            </Show>
            <span class="grow" />
            <Show when={commit()}>{(hash) => (
              <>
              <code title={hash()}>{hash().slice(0, 10)}</code>
              <button type="button" class="git-toggle" onClick={() => setTree((visible) => !visible)}>
                <Icon name={tree() ? "rows" : "folder"} />{tree() ? t.git.patch : t.git.snapshot}
              </button>
              </>
            )}</Show>
          </header>
          <Show when={tree() && commit()}>{(hash) => (
            <Snapshot sessionId={props.sessionId} commit={hash()} open={open} />
          )}</Show>
          <div class="patch-browser" hidden={tree()}>
          <Show when={directory()}>
            <nav class="patch-files" aria-label={t.git.files}>
              <input type="search" placeholder={t.git.filter} aria-label={t.git.filter} value={filter()}
                onInput={(event) => setFilter(event.currentTarget.value)} />
              <For each={groups()} fallback={<p class="hint">{t.git.noMatches}</p>}>{([folder, files]) => (
                <details open>
                  <summary><FolderIcon open />{folder}</summary>
                  <For each={files}>{(path) => (
                    <button type="button" class="row-line" title={path} onClick={() => locate(path)}>
                      <FileIcon path={path} /><bdi class="row-name">{baseName(path)}</bdi>
                    </button>
                  )}</For>
                </details>
              )}</For>
            </nav>
          </Show>
          <div class="dock-scroll viewer-diffs" ref={patches} onPointerDown={definition}>
            <Show when={loaded().message}><pre class="commit-message">{loaded().message}</pre></Show>
            <For each={loaded().diffs} fallback={<p class="hint">{t.viewer.noChanges}</p>}>
              {(file) => (
                <Diff diff={file} split={split()} onOpen={() => open(file.path, undefined, /^@@ -\d+(?:,\d+)? \+0,0 @@/.test(file.patch))}
                  onLine={(line, before) => open(file.path, line, before)} />
              )}
            </For>
          </div>
          </div>
        </>
      )}
    </Show>
  );
}

function Snapshot(props: { sessionId: string; commit: string; open: (path: string) => void }): JSX.Element {
  let path = "";
  const dir = createLoad(() => query(props.sessionId, { kind: "git_tree", commit: props.commit, path }, "dir"));
  const browse = (next: string) => {
    path = next;
    dir.reload();
  };
  onSettled(dir.reload);
  return (
    <div class="dock-scroll snapshot">
      <Show when={dir.busy()}><p class="hint">{t.chat.loading}</p></Show>
      <Show when={dir.problem()}><p class="hint problem">{dir.problem()}</p></Show>
      <Show when={dir.data()}>{(current) => (
        <>
          <header class="viewer-bar">
            <IconButton icon="home" label={t.git.snapshot} onClick={() => browse("")} />
            <Show when={current().path}>
              <IconButton icon="up" label=".." onClick={() => browse(current().path.split("/").slice(0, -1).join("/"))} />
            </Show>
            <code>/{current().path}</code>
          </header>
          <For each={current().entries} keyed={(file) => file.name} fallback={<p class="hint">{t.git.emptyTree}</p>}>
            {(file) => (
              <button type="button" class="row-line" onClick={() => {
                const next = [current().path, file().name].filter(Boolean).join("/");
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
