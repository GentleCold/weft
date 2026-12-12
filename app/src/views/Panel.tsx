// The panel beside a session: what the agent changed, the files it handed
// over, the working directory, git, and the CLI's skills and plugins.

import { createEffect, createMemo, createSignal, For, Match, onSettled, Show, Switch, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { collectChanges, sharedFiles, type SharedFile } from "../lib/changes";
import { compactBytes, relativeTime } from "../lib/format";
import { createLoad, type Load } from "../lib/load";
import { baseName } from "../lib/paths";
import type { DirEntry, Extension } from "../proto";
import { fileOf } from "../state/files";
import { content, query } from "../state/sessions";
import { panel, PANEL_TABS, setViewing, showPanel, type PanelTab } from "../state/ui";
import { t } from "../strings";
import { ChangeList } from "./changes";
import { FileIcon, FolderIcon, PathLabel } from "./fileicon";
import { Icon, IconButton } from "./ui";

export function Panel(props: { sessionId: string }): JSX.Element {
  // A panel belongs to one session for its whole life.
  const sessionId = untrack(() => props.sessionId);
  const tab = (): PanelTab => panel() ?? "changes";
  return (
    <aside class="panel">
      <header class="panel-head">
        <span class="only-narrow">
          <IconButton icon="back" label={t.chat.back} onClick={() => showPanel(null)} />
        </span>
        <div class="tabs" role="tablist">
          <For each={PANEL_TABS}>
            {(name) => (
              <button
                type="button"
                role="tab"
                aria-selected={tab() === name ? "true" : "false"}
                class={{ on: tab() === name }}
                onClick={() => showPanel(name)}
              >
                {t.panel.tabs[name]}
              </button>
            )}
          </For>
        </div>
        <span class="not-narrow">
          <IconButton icon="close" label={t.common.close} onClick={() => showPanel(null)} />
        </span>
      </header>
      <div class="panel-body">
        <Switch>
          <Match when={tab() === "changes"}>
            <Changes sessionId={sessionId} />
          </Match>
          <Match when={tab() === "files"}>
            <Shared sessionId={sessionId} />
          </Match>
          <Match when={tab() === "tree"}>
            <Tree sessionId={sessionId} />
          </Match>
          <Match when={tab() === "git"}>
            <Git sessionId={sessionId} />
          </Match>
          <Match when={tab() === "extensions"}>
            <Extensions sessionId={sessionId} />
          </Match>
        </Switch>
      </div>
    </aside>
  );
}

/** Fetches when the tab appears and again whenever a turn of the session
 *  ends, since that is when the machine has changed. */
function useFresh(sessionId: string, load: Load<unknown>): void {
  onSettled(load.reload);
  let was = untrack(() => content.views[sessionId]?.state);
  createEffect(
    () => content.views[sessionId]?.state,
    (state) => {
      const ended = was !== undefined && was !== "idle" && (state === "idle" || state === "error");
      was = state;
      if (ended) load.reload();
    },
  );
}

/** The line a tab shows instead of its content while there is none. */
function Waiting(props: { load: Load<unknown> }): JSX.Element {
  return <p class={{ hint: true, problem: !!props.load.problem() }}>{props.load.problem() || t.chat.loading}</p>;
}

function Changes(props: { sessionId: string }): JSX.Element {
  const changes = createMemo(() => collectChanges(content.views[props.sessionId]?.items ?? []));
  return (
    <Show when={changes().length > 0} fallback={<p class="hint">{t.panel.noChanges}</p>}>
      <ChangeList changes={changes()} />
    </Show>
  );
}

function Shared(props: { sessionId: string }): JSX.Element {
  const files = createMemo(() => sharedFiles(content.views[props.sessionId]?.items ?? []));
  const open = (file: SharedFile) => setViewing({ kind: "file", sessionId: props.sessionId, path: file.path });
  return (
    <Show when={files().length > 0} fallback={<p class="hint">{t.panel.noFiles}</p>}>
      <div class="shared">
        <For each={files().filter((file) => file.image)}>
          {(file) => {
            const state = () => fileOf(props.sessionId, file.path);
            const url = () => {
              const current = state();
              return current.status === "ready" ? current.file.url : null;
            };
            return (
              <button type="button" class="thumb" title={file.path} onClick={() => open(file)}>
                <Show when={url()} fallback={<span class="muted">{baseName(file.path)}</span>}>
                  {(source) => <img src={source()} alt={file.label} />}
                </Show>
              </button>
            );
          }}
        </For>
      </div>
      <ul class="rows">
        <For each={files().filter((file) => !file.image)}>
          {(file) => (
            <li>
              <button type="button" class="row-line" title={file.path} onClick={() => open(file)}>
                <FileIcon path={file.path} />
                <span class="row-name">{file.label || baseName(file.path)}</span>
                <span class="muted row-note">{baseName(file.path)}</span>
              </button>
            </li>
          )}
        </For>
      </ul>
    </Show>
  );
}

function Tree(props: { sessionId: string }): JSX.Element {
  return (
    <div class="tree">
      <TreeDir sessionId={props.sessionId} path="." depth={0} />
    </div>
  );
}

/** The directories opened in each session's tree, by path: the tree is
 *  as it was left when the panel shows it again. */
const openedDirs = new Map<string, Set<string>>();

/** A directory and, once opened, what is in it. The root is always open. */
function TreeDir(props: { sessionId: string; path: string; name?: string; depth: number }): JSX.Element {
  const root = untrack(() => props.depth === 0);
  const kept = untrack(() => {
    const dirs = openedDirs.get(props.sessionId) ?? new Set<string>();
    openedDirs.set(props.sessionId, dirs);
    return dirs;
  });
  const [open, setOpen] = createSignal(root || untrack(() => kept.has(props.path)));
  const listing = createLoad(() => query(props.sessionId, { kind: "list_dir", path: props.path }, "dir"));
  if (root) useFresh(props.sessionId, listing);
  else if (untrack(open)) onSettled(listing.reload);
  const toggle = () => {
    const now = !open();
    setOpen(now);
    if (now) kept.add(props.path);
    else kept.delete(props.path);
    if (now && !listing.data()) listing.reload();
  };
  // Git's own store is not something to browse.
  const shown = (entries: DirEntry[]) => entries.filter((entry) => !(entry.dir && entry.name === ".git"));
  const child = (entry: DirEntry) => `${listing.data()?.path ?? props.path}/${entry.name}`;
  const indent = (depth: number) => ({ "padding-left": `${8 + depth * 14}px` });
  // A line down from the directory's chevron, beside what is in it.
  const guide = (depth: number) => ({ "--guide": `${8 + (depth - 1) * 14 + 6}px` });
  return (
    <>
      <Show when={!root}>
        <button
          type="button"
          class={{ "tree-row": true, open: open() }}
          style={indent(props.depth - 1)}
          onClick={toggle}
        >
          <Icon name="chevron" />
          <FolderIcon open={open()} />
          <span class="row-name">{props.name}</span>
        </button>
      </Show>
      <Show when={open()}>
        <div class={{ "tree-kids": true, root }} style={guide(props.depth)}>
          <Show when={listing.data()} fallback={<Waiting load={listing} />}>
            {(dir) => (
              <For
                each={shown(dir().entries)}
                keyed={(entry) => entry.name}
                fallback={<p class="hint">{t.panel.emptyDir}</p>}
              >
                {(entry) => (
                  <Show
                    when={entry().dir}
                    fallback={
                      <button
                        type="button"
                        class="tree-row"
                        style={indent(props.depth)}
                        onClick={() => setViewing({ kind: "file", sessionId: props.sessionId, path: child(entry()) })}
                      >
                        <span class="tree-gap" />
                      <FileIcon path={entry().name} />
                        <span class="row-name">{entry().name}</span>
                        <span class="muted row-note">{compactBytes(entry().size)}</span>
                      </button>
                    }
                  >
                    <TreeDir
                      sessionId={props.sessionId}
                      path={child(entry())}
                      name={entry().name}
                      depth={props.depth + 1}
                    />
                  </Show>
                )}
              </For>
            )}
          </Show>
        </div>
      </Show>
    </>
  );
}

function Git(props: { sessionId: string }): JSX.Element {
  const status = createLoad(() => query(props.sessionId, { kind: "git_status" }, "git"));
  useFresh(props.sessionId, status);
  const view = (title: string, what: Parameters<typeof query>[1]) =>
    setViewing({ kind: "git", sessionId: props.sessionId, title, query: what });
  return (
    <Show when={status.data()} fallback={<Waiting load={status} />}>
      {(git) => (
        <>
          <header class="panel-line">
            <span class="chip chip-branch">{git().branch || "HEAD"}</span>
            <span class="muted">{t.panel.changed(git().files.length)}</span>
            <span class="grow" />
            <IconButton icon="refresh" label={t.viewer.reload} onClick={status.reload} />
          </header>
          <ul class="rows">
            <For each={git().files} keyed={(file) => file.path}>
              {(file) => (
                <li>
                  <button
                    type="button"
                    class="row-line"
                    title={file().path}
                    onClick={() => view(file().path, { kind: "git_diff", path: file().path })}
                  >
                    <FileIcon path={file().path} />
                    <PathLabel path={file().path} />
                    <span class="git-status" data-status={file().status.trim()[0]}>
                      {file().status.trim() === "??" ? "U" : file().status.trim()}
                    </span>
                  </button>
                </li>
              )}
            </For>
          </ul>
          <h3 class="panel-title">{t.panel.commits}</h3>
          <ul class="rows">
            <For
              each={git().commits}
              keyed={(commit) => commit.hash}
              fallback={<p class="hint">{t.panel.noCommits}</p>}
            >
              {(commit) => (
                <li>
                  <button
                    type="button"
                    class="row-line"
                    title={commit().subject}
                    onClick={() =>
                      view(`${commit().hash} ${commit().subject}`, { kind: "git_show", commit: commit().hash })
                    }
                  >
                    <code class="muted">{commit().hash}</code>
                    <span class="row-name">{commit().subject}</span>
                    <span class="muted row-note">{relativeTime(commit().at)}</span>
                  </button>
                </li>
              )}
            </For>
          </ul>
        </>
      )}
    </Show>
  );
}

function Extensions(props: { sessionId: string }): JSX.Element {
  const [list, setList] = createSignal<Extension[]>();
  const [problem, setProblem] = createSignal("");
  const [switching, setSwitching] = createSignal("");
  const take = (reply: Promise<{ extensions: Extension[] }>) =>
    reply
      .then((answer) => setList(answer.extensions))
      .catch((error: Error) => setProblem(error.message))
      .finally(() => setSwitching(""));
  onSettled(() => {
    take(query(props.sessionId, { kind: "extensions" }, "extensions"));
  });
  const flip = (extension: Extension) => {
    setSwitching(extension.id);
    setProblem("");
    take(
      query(props.sessionId, { kind: "set_extension", id: extension.id, enabled: !extension.enabled }, "extensions"),
    );
  };
  const group = (kind: Extension["kind"]) => (list() ?? []).filter((extension) => extension.kind === kind);
  return (
    <Show when={list()} fallback={<p class={{ hint: true, problem: !!problem() }}>{problem() || t.chat.loading}</p>}>
      <Show when={problem()}>
        <p class="hint problem">{problem()}</p>
      </Show>
      <For each={["plugin", "skill"] as const}>
        {(kind) => (
          <>
            <h3 class="panel-title">
              {t.panel.extensionKinds[kind]} · {group(kind).length}
            </h3>
            <ul class="extensions">
              <For each={group(kind)} keyed={(extension) => extension.id} fallback={<p class="hint">{t.panel.none}</p>}>
                {(extension) => (
                  <li class={{ off: !extension().enabled }}>
                    <div class="extension-head">
                      <strong title={extension().name}>{extension().name}</strong>
                      {/* Where it comes from, unless that is its own name. */}
                      <Show when={extension().source && extension().source !== extension().name}>
                        <span class="extension-source">{extension().source}</span>
                      </Show>
                      <Show
                        when={extension().switchable}
                        fallback={
                          <Show when={!extension().enabled}>
                            <span class="muted">{t.panel.off}</span>
                          </Show>
                        }
                      >
                        <button
                          type="button"
                          role="switch"
                          class={{ switch: true, on: extension().enabled }}
                          aria-checked={extension().enabled ? "true" : "false"}
                          aria-label={extension().name}
                          disabled={switching() !== ""}
                          onClick={() => flip(extension())}
                        >
                          <i />
                        </button>
                      </Show>
                    </div>
                    <Show when={extension().description}>
                      <p class="muted">{extension().description}</p>
                    </Show>
                  </li>
                )}
              </For>
            </ul>
          </>
        )}
      </For>
    </Show>
  );
}
