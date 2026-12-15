import { createEffect, createMemo, createSignal, For, Match, onSettled, Show, Switch, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { sharedFiles, type SharedFile } from "../lib/changes";
import { branchLabel, compactBytes, compactNumber, relativeTime } from "../lib/format";
import { createLoad, type Load } from "../lib/load";
import { baseName, isImagePath } from "../lib/paths";
import type { DirEntry, MemoryFile } from "../proto";
import { fileOf } from "../state/files";
import { isPinned, pinnedPictures, showPicture, temporaryPins, togglePicture } from "../state/pictures";
import { content, extensions, extensionVersion, memory, query, readAll, refreshContext } from "../state/sessions";
import { panel, narrow, sizePanel, PANEL_TABS, showPanel, view, viewing, type PanelTab } from "../state/ui";
import { t } from "../strings";
import { Delta } from "./Diff";
import { Extensions } from "./Extensions";
import { FileIcon, FolderIcon, PathLabel } from "./fileicon";
import { Select } from "./pick";
import { BusyDots, DragLine, Icon, IconButton } from "./ui";
import { useWorkingCopy } from "./workingCopy";

export function Panel(props: { sessionId: string }): JSX.Element {
  // A panel belongs to one session for its whole life.
  const sessionId = untrack(() => props.sessionId);
  const tab = (): PanelTab => panel() ?? PANEL_TABS[0];
  return (
    <aside class="panel">
      <Show when={!narrow()}>
        <DragLine class="panel-line-grip" title={t.panel.resize}
          edge={(line) => line.parentElement!.getBoundingClientRect().left}
          onMove={(line, position, keep) => sizePanel(line.parentElement!.getBoundingClientRect().right - position, keep)}
          onReset={() => sizePanel(0, true)} />
      </Show>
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
          <Match when={tab() === "files"}>
            <Show when={temporaryPins()}><p class="hint problem" role="status">{t.zoom.temporary}</p></Show>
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
          <Match when={tab() === "memory"}>
            <Memory sessionId={sessionId} />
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

function Shared(props: { sessionId: string }): JSX.Element {
  const files = createMemo(() => readAll(props.sessionId, sharedFiles));
  const pins = createMemo(() => pinnedPictures(props.sessionId));
  const open = (file: SharedFile) => view({ kind: "file", sessionId: props.sessionId, path: file.path });
  const visible = new WeakMap<Element, (show: boolean) => void>();
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) visible.get(entry.target)?.(entry.isIntersecting);
  });
  onSettled(() => () => observer.disconnect());
  return (
    <Show when={files().length || pins().length} fallback={<p class="hint">{t.panel.noFiles}</p>}>
      <Show when={pins().length > 0}>
        <h3 class="panel-title">{t.zoom.pinned}</h3>
        <ul class="rows">
          <For each={pins()}>{(picture) => (
            <li class="pinned-picture">
              <button type="button" class="row-line" title={picture.path}
                onClick={() => showPicture(props.sessionId, picture.path, picture.label, pins())}>
                <FileIcon path={picture.path} />
                <span class="row-name">{picture.label || baseName(picture.path)}</span>
              </button>
              <IconButton icon="pin" on label={t.zoom.unpin} onClick={() => togglePicture(props.sessionId, picture)} />
            </li>
          )}</For>
        </ul>
      </Show>
      <div class="shared">
        <For each={files().filter((file) => file.image)} keyed={(file) => file.path}>
          {(file) => {
            let thumb!: HTMLButtonElement;
            const [shown, setShown] = createSignal(false);
            onSettled(() => {
              visible.set(thumb, setShown);
              observer.observe(thumb);
              return () => observer.unobserve(thumb);
            });
            const url = () => {
              if (!shown()) return null;
              const current = fileOf(props.sessionId, file().path);
              return current.status === "ready" ? current.file.url : null;
            };
            const pinned = () => isPinned(props.sessionId, file().path);
            return (
              <div class="shared-picture">
                <button ref={thumb} type="button" class="thumb" title={file().path}
                  onClick={() => showPicture(props.sessionId, file().path, file().label)}>
                  <Show when={url()} fallback={<span class="muted">{baseName(file().path)}</span>}>
                    {(source) => <img src={source()} alt={file().label} />}
                  </Show>
                </button>
                <IconButton icon="pin" on={pinned()} label={pinned() ? t.zoom.unpin : t.zoom.pin}
                  onClick={() => togglePicture(props.sessionId, file())} />
              </div>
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
                <Show when={file.label && file.label !== baseName(file.path)}>
                  <span class="muted row-note">{baseName(file.path)}</span>
                </Show>
              </button>
            </li>
          )}
        </For>
      </ul>
    </Show>
  );
}

function Tree(props: { sessionId: string }): JSX.Element {
  const [path, setPath] = createSignal(".");
  return (
    <div class="tree">
      <Show when={path()} keyed>
        {(root) => <TreeDir sessionId={props.sessionId} path={root} depth={0} navigate={setPath} />}
      </Show>
    </div>
  );
}

/** The directories opened in each session's tree, by path: the tree is
 *  as it was left when the panel shows it again. */
const openedDirs = new Map<string, Set<string>>();

/** A directory and, once opened, what is in it. The root is always open. */
function TreeDir(props: { sessionId: string; path: string; name?: string; depth: number; navigate?: (path: string) => void }): JSX.Element {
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
  // Keep project internals and dependencies out of the default tree.
  const shown = (entries: DirEntry[]) => entries.filter((entry) => !(entry.dir && [".git", ".weft", "node_modules", ".venv", "__pycache__"].includes(entry.name)));
  const child = (entry: DirEntry) => `${listing.data()?.path ?? props.path}/${entry.name}`;
  const openFile = (entry: DirEntry) => {
    const siblings = isImagePath(entry.name) ? listing.data()?.entries
      .filter((other) => !other.dir && isImagePath(other.name))
      .map((other) => ({ path: child(other), label: other.name })) : undefined;
    view({ kind: "file", sessionId: props.sessionId, path: child(entry), siblings });
  };
  // The file the viewer shows is marked in the tree.
  const showing = (path: string) => {
    const now = viewing();
    return now?.kind === "file" && now.sessionId === props.sessionId && now.path === path;
  };
  const indent = (depth: number) => ({ "padding-left": `${8 + depth * 14}px` });
  const note = (message?: string) => (
    <div class={{ "tree-note": true, problem: !!listing.problem() }} style={indent(props.depth)} role="status">
      <Show when={!message}><BusyDots /></Show>
      {message || t.chat.loading}
    </div>
  );
  // A line down from the directory's chevron, beside what is in it.
  const guide = (depth: number) => ({ "--guide": `${8 + (depth - 1) * 14 + 6}px` });
  return (
    <>
      <Show when={root}>
        <div class="panel-line tree-nav">
          <IconButton icon="up" label={t.panel.parentDir} onClick={() => {
            const path = listing.data()?.path ?? props.path;
            const parent = path.replace(/[\\/][^\\/]+[\\/]*$/, "");
            props.navigate?.(/^[A-Za-z]:$/.test(parent) ? `${parent}\\` : parent || "/");
          }} />
          <IconButton icon="home" label={t.panel.homeDir} onClick={() => props.navigate?.("~")} />
          <IconButton icon="folder" label={t.panel.workDir} onClick={() => props.navigate?.(".")} />
          <code title={listing.data()?.path}>{baseName(listing.data()?.path ?? props.path)}</code>
          <IconButton icon="refresh" label={t.viewer.reload} onClick={listing.reload} />
        </div>
      </Show>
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
          <Show when={listing.data()} fallback={note(listing.problem())}>
            {(dir) => (
              <For
                each={shown(dir().entries)}
                keyed={(entry) => entry.name}
                fallback={note(t.panel.emptyDir)}
              >
                {(entry) => (
                  <Show
                    when={entry().dir}
                    fallback={
                      <button
                        type="button"
                        class={{ "tree-row": true, on: showing(child(entry())) }}
                        style={indent(props.depth)}
                        onClick={() => openFile(entry())}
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
  const [reference, setReference] = createSignal("HEAD");
  const [limit, setLimit] = createSignal(30);
  const sessionId = untrack(() => props.sessionId);
  const net = createLoad(() => query(sessionId, { kind: "net_changes" }, "net_changes"));
  const status = createLoad(() => query(sessionId, {
    kind: "git_status", reference: untrack(reference), limit: untrack(limit),
  }, "git"));
  useWorkingCopy(sessionId, net);
  useWorkingCopy(sessionId, status, { history: true });
  const load = (branch: string, count: number) => {
    setReference(branch);
    setLimit(count);
    queueMicrotask(status.reload);
  };
  const diffs = (title: string, what: Parameters<typeof query>[1]) =>
    view({ kind: "git", sessionId, title, query: what });
  const reload = () => { net.reload(); status.reload(); };
  const branch = () => status.data()?.branch;
  const summary = () => {
    const result = net.data();
    if (net.problem() || !result?.files) return;
    return result.truncated ? t.panel.truncated : t.panel.changed(result.files.length);
  };
  return (
    <>
      <header class="panel-line">
        <Show when={status.data() && net.data()?.files}>
          <span class="chip chip-branch" title={branch()}>{branchLabel(branch() ?? "") || "HEAD"}</span>
        </Show>
        <span class="git-summary" title={net.data()?.head ?? t.panel.emptyTree}>{summary()}</span>
        <span class="grow" />
        <IconButton icon="refresh" label={t.viewer.reload} disabled={net.busy() || status.busy()} onClick={reload} />
      </header>
      <Show when={net.problem() || !net.data()}><Waiting load={net} /></Show>
      <Show when={net.data()?.files !== null} fallback={<p class="hint">{t.panel.noRepository}</p>}>
        <Show when={!net.problem() && net.data()?.files}>{(files) => (
          <ul class="changes" aria-busy={net.busy() ? "true" : "false"}>
            <For each={files()} keyed={(file) => file.path}>
              {(file) => (
                <li>
                  <button type="button" class="change" title={file().path}
                    onClick={() => diffs(file().path, { kind: "git_diff", path: file().path })}>
                    <FileIcon path={file().path} />
                    <PathLabel path={file().path} />
                    <Show when={file().added || file().removed} fallback={
                      <small class="muted">{file().untracked ? t.panel.newFile : t.panel.metadata}</small>
                    }>
                      <Delta added={file().added ?? 0} removed={file().removed ?? 0} />
                    </Show>
                  </button>
                </li>
              )}
            </For>
          </ul>
        )}</Show>
        <Show when={status.data()} fallback={net.data() && !net.problem() && <Waiting load={status} />}>{(git) => (
          <>
            <h3 class="panel-title">{t.panel.commits}</h3>
            <div class="git-branches">
              <Select value={reference()} label={t.git.branch} find={t.git.branch} onChange={(name) => load(name, 30)}
                options={[{ value: "HEAD", label: t.git.current }, ...git().branches.map((name) => ({
                  value: name, label: name.replace(/^refs\/(heads|remotes)\//, ""), icon: "branch" as const,
                }))]} />
            </div>
            <Show when={status.problem()}><p class="hint problem">{status.problem()}</p></Show>
            <Show when={status.busy()}><p class="hint">{t.chat.loading}</p></Show>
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
                        diffs(`${commit().hash.slice(0, 8)} ${commit().subject}`, {
                          kind: "git_show", commit: commit().hash,
                        })
                      }
                    >
                      <span class="commit-summary">
                        <strong>{commit().subject}</strong>
                        <small>
                          <code>{commit().hash.slice(0, 8)}</code> · {commit().author} · {relativeTime(commit().at)}
                        </small>
                      </span>
                    </button>
                  </li>
                )}
              </For>
            </ul>
            <Show when={git().more}>
              <button class="row-line" disabled={status.busy()} onClick={() => load(reference(), limit() + 30)}>
                  {t.git.more}
                </button>
            </Show>
          </>
        )}</Show>
      </Show>
    </>
  );
}

/** The sources available to the session, independent of what the CLI
 *  actually included in a particular prompt. */
function Memory(props: { sessionId: string }): JSX.Element {
  const listing = createLoad(() => memory(props.sessionId), { clearOnError: true });
  useFresh(props.sessionId, listing);
  const skills = createLoad(() => extensions(props.sessionId), { clearOnError: true });
  const version = () => extensionVersion(props.sessionId);
  const initial = untrack(version);
  createEffect(version, (value) => {
    if (value !== initial) listing.reload();
    skills.reload();
  });
  const reload = () => refreshContext(props.sessionId);
  const enabled = createMemo(() => skills.data()?.extensions.filter((item) => item.kind === "skill" && item.enabled));
  const usage = () => content.views[props.sessionId]?.usage;
  const cached = () => Math.min(100, Math.round(100 * (usage()?.cached ?? 0) / Math.max(1, usage()?.input ?? 0)));
  const mode = () => listing.data()?.mode ?? "unknown";
  const rulesOnly = () => mode() === "unknown" || mode() === "disabled" || mode() === "write_only" || mode() === "read_disabled";
  const sources = createMemo(() => {
    const groups = new Map<MemoryFile["scope"], MemoryFile[]>();
    let count = 0, bytes = 0;
    for (const file of listing.data()?.files ?? []) {
      if (rulesOnly() && file.scope !== "project" && file.scope !== "user") continue;
      if (!groups.has(file.scope)) groups.set(file.scope, []);
      groups.get(file.scope)!.push(file);
      if (file.scope !== "internal") {
        count++;
        bytes += file.size;
      }
    }
    return { groups, count, bytes };
  });
  const of = (scope: MemoryFile["scope"]) => sources().groups.get(scope) ?? [];
  const scopes = createMemo(() => (["index", "agent", "project", "user", "summary", "internal"] as const)
    .filter((scope) => of(scope).length));
  return (
    <Show when={listing.data()} fallback={
      <>
        <Waiting load={listing} />
        <Show when={listing.problem()}><button class="row-line" onClick={reload}>{t.viewer.reload}</button></Show>
      </>
    }>
      {(memory) => (
        <>
          <section class="context-overview">
            <header><span class="weave" aria-hidden="true" /><strong>{t.panel.context}</strong>
              <span class="grow" /><IconButton icon="refresh" label={t.viewer.reload}
                disabled={listing.busy()} onClick={reload} />
            </header>
            <div class="context-mode" data-mode={mode()} role="status">
              <Icon name="context" />
              <div><strong>{t.panel.memoryModes[mode()]}</strong>
                <Show when={t.panel.modeHints[mode()]}>{(hint) => <p class="muted">{hint()}</p>}</Show>
              </div>
            </div>
            <Show when={usage()?.input} fallback={<p class="context-empty muted">{t.panel.contextEmpty}</p>}>
              <p class="muted">{t.panel.contextInfo}</p>
              <div class="context-totals">
                <div>{t.panel.usage.input}<b>{compactNumber(usage()?.input ?? 0)}</b></div>
                <div>{t.panel.usage.output}<b>{compactNumber(usage()?.output ?? 0)}</b></div>
                <div>{t.panel.usage.cached}<b>{cached()}%</b></div>
              </div>
              <div class="context-meter" role="meter" aria-label={t.panel.usage.cached}
                aria-valuemin={0} aria-valuemax={100} aria-valuenow={cached()}>
                <i style={{ width: `${cached()}%` }} />
              </div>
            </Show>
            <Show when={enabled()}>{(list) => (
              <button class="context-link" type="button" onClick={() => showPanel("extensions")}>
                {t.panel.skillsOn(list().length)}<Icon name="chevron" />
              </button>
            )}</Show>
          </section>
          <Show when={memory().briefing}>{(prompt) => (
            <details class="context-group">
              <summary>{t.panel.briefing}<Icon name="chevron" /></summary>
              <p class="hint">{t.panel.briefingNote}</p>
              <pre class="code">{prompt()}</pre>
            </details>
          )}</Show>
          <Show when={mode() === "enabled" && of("internal").length && !of("agent").length && !of("index").length}>
            <p class="context-pending">{t.panel.memoryPending}</p>
          </Show>
          <Show when={sources().count > 0}>
            <div class="context-sources">
              <strong>{t.panel.memoryCount(sources().count, rulesOnly())}</strong>
              <span class="grow" />
              <code>{compactBytes(sources().bytes)}</code>
            </div>
            <p class="context-caption muted">{t.panel.memoryHint}</p>
          </Show>
          <Show when={scopes().length > 0} fallback={
            <section class="context-blank"><Icon name="folder" />
              <strong>{rulesOnly() ? t.panel.noRules : t.panel.noMemory}</strong>
              <p>{rulesOnly() ? t.panel.noRulesHint : t.panel.noMemoryHint}</p>
            </section>
          }>
            <For each={scopes()}>
              {(scope) => {
                const initialOpen = scope !== "summary" && scope !== "internal";
                const [open, setOpen] = createSignal(initialOpen);
                return (
                  <details class="context-group" open={initialOpen} onToggle={(e) => setOpen(e.currentTarget.open)}>
                    <summary class="panel-title context-scope" data-scope={scope}>
                      {t.panel.memoryScopes[scope]} <span>{of(scope).length}</span>
                      <Icon name="chevron" />
                    </summary>
                    <Show when={open()}>
                      <Show when={scope === "internal"}><p class="context-caption muted">{t.panel.internalHint}</p></Show>
                      <ul class="rows">
                        <For each={of(scope)} keyed={(file) => file.path}>
                          {(file) => (
                            <li>
                              <button
                                type="button"
                                class="row-line"
                                title={file().path}
                                onClick={() => view({ kind: "file", sessionId: props.sessionId, path: file().path })}
                              >
                                <FileIcon path={file().path} />
                                <PathLabel path={file().name} />
                                <span class="muted row-note">{compactBytes(file().size)}</span>
                              </button>
                            </li>
                          )}
                        </For>
                      </ul>
                    </Show>
                  </details>
                );
              }}
            </For>
          </Show>
        </>
      )}
    </Show>
  );
}
