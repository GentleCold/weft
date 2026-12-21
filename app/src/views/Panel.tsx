import { createEffect, createMemo, createSignal, For, Match, onCleanup, onSettled, Show, Switch, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { byId } from "../lib/list";
import { hub, sessionOf } from "../state/hub";
import { changeTree } from "../lib/changeTree";
import { branchLabel, compactBytes, compactNumber, relativeTime } from "../lib/format";
import { createLoad, type Load } from "../lib/load";
import type { MemoryFile } from "../proto";
import { explorer, preparePanel } from "../state/explorer";
import { content, extensions, extensionVersion, memory, refreshContext } from "../state/sessions";
import { panel, panelOver, narrow, sizePanel, groupOf, PANEL_GROUPS, showPanel, view, viewing, type PanelTab } from "../state/ui";
import { t } from "../strings";
import { BranchReview } from "./BranchReview";
import { ChangeTree } from "./ChangeTree";
import { Extensions } from "./Extensions";
import { FileIcon, PathLabel } from "./fileicon";
import { Select } from "./pick";
import { SharedFiles } from "./SharedFiles";
import { Tree } from "./Tree";
import { DragLine, Icon, IconButton } from "./ui";
import { useWorkingCopy } from "./workingCopy";

export function Panel(props: { sessionId: string; covered: boolean }): JSX.Element {
  // A panel belongs to one session for its whole life.
  const sessionId = untrack(() => props.sessionId);
  const tab = (): PanelTab => panel() ?? "files";
  const tabs = (): readonly PanelTab[] => PANEL_GROUPS[groupOf(tab())];
  let intent: number | undefined;
  const cancel = () => window.clearTimeout(intent);
  const prepare = (name: PanelTab) => {
    cancel();
    if (tab() !== name && (name === "tree" || name === "git")) preparePanel(sessionId, name);
  };
  onCleanup(cancel);
  let body!: HTMLDivElement;
  const position = (name: PanelTab) => name === "tree" ? "treeTop" : name === "git" ? "gitTop" : null;
  createEffect(tab, (name) => {
    const key = position(name);
    const top = key ? explorer(sessionId)[key] : 0;
    // An evicted directory can fill in later, including expanded children.
    // Keep restoring until the offset fits or the user takes over.
    let watcher: ResizeObserver | undefined;
    const events = ["wheel", "touchstart", "pointerdown", "keydown"];
    const stop = () => {
      cancelAnimationFrame(frame);
      watcher?.disconnect();
      for (const event of events) body.removeEventListener(event, stop);
    };
    const restore = () => {
      body.scrollTop = top;
      if (body.scrollTop >= top - 1) stop();
    };
    const frame = requestAnimationFrame(() => {
      const tree = name === "tree" && top > 0 && body.querySelector(".tree");
      if (tree) {
        watcher = new ResizeObserver(restore);
        watcher.observe(tree);
      }
      restore();
    });
    for (const event of events) body.addEventListener(event, stop, { passive: true });
    return stop;
  });
  return (
    <aside class="panel" tabindex="-1" aria-label={t.panel.tabs[tab()]} inert={props.covered}>
      <Show when={!narrow() && !panelOver()}>
        <DragLine class="panel-line-grip" title={t.panel.resize}
          edge={(line) => line.parentElement!.getBoundingClientRect().left}
          onMove={(line, position, keep) => sizePanel(line.closest(".workbench")!.getBoundingClientRect().right - position, keep)}
          onReset={() => sizePanel(0, true)} />
      </Show>
      <header class="panel-head">
        <span class="only-narrow">
          <IconButton icon="back" label={t.chat.back} onClick={() => showPanel(null)} />
        </span>
        <Show when={tabs().length > 1} fallback={<strong class="panel-heading">{t.panel.tabs[tab()]}</strong>}>
          <div class="tabs" role="group" aria-label={t.panel.groups[groupOf(tab())]}>
            <For each={tabs()}>{(name) => (
              <button type="button" aria-pressed={tab() === name ? "true" : "false"}
                class={{ on: tab() === name }} onClick={() => showPanel(name)}
                onPointerEnter={(event) => {
                  cancel();
                  if (event.pointerType === "mouse") intent = window.setTimeout(() => prepare(name), 110);
                }}
                onPointerLeave={cancel} onPointerDown={cancel} onFocus={() => prepare(name)}>
                {t.panel.tabs[name]}
              </button>
            )}</For>
          </div>
        </Show>
        <span class="not-narrow">
          <IconButton icon="close" label={t.common.close} onClick={() => showPanel(null)} />
        </span>
      </header>
      <div class="panel-body" ref={body} onScroll={() => {
        const key = position(tab());
        if (key) explorer(sessionId)[key] = body.scrollTop;
      }}>
        <Switch>
          <Match when={tab() === "files"}>
            <SharedFiles sessionId={sessionId} />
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

function Git(props: { sessionId: string }): JSX.Element {
  const sessionId = untrack(() => props.sessionId);
  const state = explorer(sessionId);
  const [reference, setReference] = createSignal(state.history);
  const [limit, setLimit] = createSignal(state.limit);
  const net = createLoad(state.changes.load, { initial: state.changes.data });
  const status = createLoad((refresh, signal) => state.log().load(refresh, signal), { initial: state.log().data });
  useWorkingCopy(sessionId, net, { key: state.revision });
  useWorkingCopy(sessionId, status, { history: true, key: state.revision });
  const load = (branch: string, count: number, target?: string) => {
    setReference(branch);
    setLimit(count);
    state.log(branch, count, target);
    status.reload();
  };
  const branch = () => status.data()?.branch;
  const head = () => net.data()?.head;
  const tree = createMemo(() => changeTree(net.data()?.files ?? []));
  const current = () => {
    const tab = viewing();
    return tab?.kind === "git" && tab.sessionId === sessionId && !tab.commit ? tab.path : undefined;
  };
  return (
    <>
      <header class="panel-line">
        <Show when={status.data() && net.data()?.files}>
          <span class="chip chip-branch" title={branch()}>{branchLabel(branch() ?? "") || "HEAD"}</span>
        </Show>
        <Show when={net.data()?.files}>
          <code class="git-summary" title={head() ?? t.panel.emptyTree}>{head()?.slice(0, 8) ?? t.panel.emptyTree}</code>
        </Show>
        <span class="grow" />
        <IconButton icon="refresh" label={t.viewer.reload} disabled={net.busy() || status.busy()} onClick={state.refresh} />
      </header>
      <Show when={net.problem() || !net.data()}><Waiting load={net} /></Show>
      <Show when={net.data()?.files !== null} fallback={<p class="hint">{t.panel.noRepository}</p>}>
        <Show when={status.data()}>{(git) =>
          <BranchReview id={sessionId} git={git()} compare={(ref) => load(reference(), limit(), ref)} />}
        </Show>
        <Show when={!net.problem() && net.data()?.files}>{(files) => <>
          <h3 class="panel-title" aria-busy={net.busy() ? "true" : "false"}>{t.panel.changed(files().length)}</h3>
          <Show when={files().length}>
            <ChangeTree tree={tree()} path={current()} truncated={net.data()?.truncated}
              select={(path) => view({ kind: "git", sessionId, title: t.git.current, path })} />
          </Show>
        </>}</Show>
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
            <ul class="rows">
              <For
                each={git().commits}
                keyed={(commit) => commit.hash}
                fallback={<p class="hint">{t.panel.noCommits}</p>}
              >
                {(commit, index) => (
                  <li>
                    <Show when={!status.busy() && !status.problem() && commit().shared !== undefined &&
                      commit().shared !== git().commits[index() - 1]?.shared}>
                      <div class={{ "commit-group": true, shared: commit().shared }}>
                        {commit().shared ? t.git.shared(git().target?.replace(/^refs\/(heads|remotes)\//, "") ?? "")
                          : t.git.unique}
                      </div>
                    </Show>
                    <button
                      type="button"
                      class="row-line"
                      title={commit().subject}
                      onClick={() => view({ kind: "git", sessionId, title: commit().subject, commit: commit().hash })}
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
  const enabled = createMemo(() =>
    skills.data()?.extensions.filter((item) => item.kind === "skill" && item.enabled && !item.disabled_by_cli),
  );
  const usage = () => content.views[props.sessionId]?.usage;
  const windowOnly = () => byId(hub.presets, sessionOf(props.sessionId)?.preset_id)?.cli === "agy";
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
            <header class="context-mode" data-mode={mode()} role="status">
              <Icon name="context" />
              <strong>{t.panel.memoryModes[mode()]}</strong>
              <span class="grow" />
              <IconButton icon="refresh" label={t.viewer.reload} disabled={listing.busy()} onClick={reload} />
            </header>
            <Show when={t.panel.modeHints[mode()]}>{(hint) => <p class="context-empty muted">{hint()}</p>}</Show>
            <Show when={usage()?.input} fallback={<p class="context-empty muted">{t.panel.contextEmpty}</p>}>
              <Show when={!windowOnly()} fallback={<p>{t.chat.window(compactNumber(usage()?.input ?? 0))}</p>}>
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
            </Show>
            <Show when={enabled()}>{(list) => (
              <button class="context-link" type="button" onClick={() => showPanel("extensions")}>
                {skills.data()?.plugins_unavailable ? t.panel.partialSkills : t.panel.skillsOn(list().length)}
                <Icon name="chevron" />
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
            <div class="context-sources" title={t.panel.memoryHint}>
              <strong>{t.panel.memoryCount(sources().count, rulesOnly())}</strong>
              <span class="grow" />
              <code>{compactBytes(sources().bytes)}</code>
            </div>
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
