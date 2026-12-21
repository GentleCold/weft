// One place to change the layout, however many panes fit.
import { For, Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import type { Arrangement, Axis } from "../lib/panes";
import { clockTime } from "../lib/format";
import { byId } from "../lib/list";
import { projectName } from "../lib/names";
import { content } from "../state/sessions";
import { closeThreadPanel, openWakes, panelOf } from "../state/thread";
import { hub, sessionOf, targetOf } from "../state/hub";
import {
  allPanes, arrangedAs, arrangePanes, canArrange, canAddPane, canCompare, canMoveDock, changeMode, closePane,
  dockBelow, groupOf, moveDock, movePane, narrow, opened,
  paneCount, paneTree, panel, panelTarget, rail, restoreViewer, selected, setDialog, showPane, showPanel, sidebarHidden,
  panelLayer, returnToChat, viewerLayer, singlePane, split, toggleSidebar, toggleSolo, viewing, workMode, type PanelGroup, type WorkMode,
} from "../state/ui";
import { t } from "../strings";
import { ThreadTitle } from "./ThreadTitle";
import { ProjectMark } from "./ProjectMark";
import { Switcher } from "./Switcher";
import { Icon, IconButton, type IconName } from "./ui";

const TOOLS: Record<PanelGroup, IconName> = { tree: "folder", memory: "context" };
const MODES: Record<WorkMode, IconName> = { chat: "conversation", compare: "columns", review: "review" };
const directions: Axis[] = ["columns", "rows"];
const arrangements: Arrangement[] = [...directions, "rightStack", "topPair", "grid"];
const shapeIcon = (mode: Arrangement): IconName => mode === "grid" ? "tiles" : mode;

function PaneChoices(props: { dismiss(): void }) {
  let from = -1;
  return (
    <div class="pane-choices">
      <For each={allPanes()}>{(id, at) => {
        const name = () => id ? sessionOf(id)?.title || t.side.untitled : t.chat.newPane;
        return (
          <div class="switch-row">
            <button type="button" title={t.chat.movePane(name())} draggable="true"
              aria-current={selected() === id ? "true" : undefined}
              onClick={() => { props.dismiss(); showPane(id); }}
              onDragStart={(event) => {
                if (!event.dataTransfer) return;
                event.dataTransfer.setData("application/x-weft-pane", String(at()));
                event.dataTransfer.effectAllowed = "move";
                from = at();
              }}
              onDragEnd={() => { from = -1; }}
              onDragOver={(event) => { if (from >= 0) event.preventDefault(); }}
              onDrop={(event) => { event.preventDefault(); movePane(from, at()); from = -1; }}
              onKeyDown={(event) => {
                if (!event.altKey || !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
                event.preventDefault();
                movePane(at(), at() + (["ArrowDown", "ArrowRight"].includes(event.key) ? 1 : -1));
              }}>
              <span class="pane-number mono">{at() + 1}</span>
              <span class="switch-name">{name()}</span>
            </button>
            <button type="button" class="switch-shut" aria-label={t.viewer.closeOne(name())}
              onClick={() => { props.dismiss(); closePane(id); }}><Icon name="close" /></button>
          </div>
        );
      }}</For>
    </div>
  );
}

function Layout() {
  const many = () => paneCount() > 1;
  return (
    <div class="pane-layout">
      <Switcher label={many() ? t.chat.paneList(paneCount()) : t.chat.layout} trigger={<>
        <Icon name={singlePane() ? "expand" : paneTree() ?
          shapeIcon(arrangements.find(arrangedAs) ?? "grid") : "columns"} />
        <span>{t.chat.layoutTab}</span>
        <Show when={many()}><small class="pane-number">{paneCount()}</small></Show>
      </>}>
        {(dismiss) => <>
          <Show when={many()}>
            <PaneChoices dismiss={dismiss} />
          </Show>
          <Show when={canAddPane()}>
            <div class="arrangements" role="group" aria-label={t.chat.splitHere}>
              <For each={directions}>{(axis) =>
                <Show when={canArrange(axis)}>
                  <button type="button" onClick={() => { dismiss(); split(selected(), null, axis); }}>
                    <Icon name={axis} />{axis === "columns" ? t.chat.split : t.chat.splitBelow}
                  </button>
                </Show>
              }</For>
            </div>
          </Show>
          <Show when={many()}>
            <div class="arrangements" role="group" aria-label={t.chat.arrange}>
              <For each={arrangements}>{(mode) =>
                <Show when={mode === "columns" || mode === "rows" ||
                  (mode === "grid" ? paneCount() >= 4 : paneCount() === 3)}>
                  <button type="button" aria-pressed={!singlePane() && arrangedAs(mode) ? "true" : "false"}
                    onClick={() => { dismiss(); arrangePanes(mode); }}>
                    <Icon name={shapeIcon(mode)} />{t.chat[mode]}
                  </button>
                </Show>
              }</For>
            </div>
            <button type="button" onClick={() => { dismiss(); toggleSolo(); }}>
              <Icon name="expand" />{singlePane() ? t.chat.restorePanes : t.chat.solo}
            </button>
          </Show>
          <Show when={opened().length}>
            <div class="work-modes" role="group" aria-label={t.viewer.arrangement}>
              <For each={Object.keys(MODES) as WorkMode[]}>{(mode) =>
                <Show when={mode !== "compare" || canCompare()}>
                  <button type="button" aria-pressed={workMode() === mode ? "true" : "false"}
                    title={t.viewer.layoutHelp[mode]} onClick={() => { dismiss(); changeMode(mode); }}>
                    <Icon name={MODES[mode]} />{t.viewer.layouts[mode]}
                  </button>
                </Show>
              }</For>
            </div>
            <Show when={viewing() && canMoveDock()}>
              <button type="button" onClick={() => { dismiss(); moveDock(); }}>
                <Icon name={dockBelow() ? "columns" : "rows"} />{dockBelow() ? t.viewer.beside : t.viewer.below}
              </button>
            </Show>
          </Show>
        </>}
      </Switcher>
    </div>
  );
}

export function WorkspaceBar(props: { dismiss?: () => void }): JSX.Element {
  const session = () => sessionOf(selected());
  const groups = Object.keys(TOOLS) as PanelGroup[];
  const project = () => byId(hub.projects, session()?.project_id);
  const active = () => {
    const thread = session();
    return thread?.archived ? undefined : thread;
  };
  const showingWakes = (id: string) => panelOf(id) && !panelLayer() && !viewerLayer();
  const toggleWakes = (id: string) => {
    if (showingWakes(id)) return closeThreadPanel(id);
    returnToChat();
    openWakes(id);
  };
  const wakeMark = () => {
    const wake = content.wakes[project()?.machine_id ?? ""]?.[selected() ?? ""];
    return wake && (wake.at ? t.wake.next(clockTime(wake.at)) : t.wake.count(wake.count));
  };
  const machine = () => selected() && targetOf(selected()!)?.machineId;
  return (
    <nav class="workspace-bar" aria-label={t.panel.title}>
      <Show when={!narrow()}>
        <Show when={sidebarHidden() && !rail()}>
          <IconButton icon="sidebar" label={t.side.show} onClick={toggleSidebar} />
          <IconButton icon="search" label={t.search.open} onClick={() => setDialog({ kind: "search" })} />
          <IconButton icon="sliders" label={t.side.settings} onClick={() => setDialog({ kind: "settings" })} />
        </Show>
        <Show when={project()}>{(p) => (
          <span class="workspace-name" title={projectName(p())}>
            <ProjectMark id={p().id} size={22} />
            <Show when={paneCount() > 1}><strong>{projectName(p())}</strong></Show>
          </span>
        )}</Show>
        <Show when={paneCount() === 1 && session()?.id} keyed fallback={<span class="grow" />}>
          {(id) => <ThreadTitle session={sessionOf(id)!} />}
        </Show>
        <Show when={opened().length && !viewing()}>
          <button type="button" class="resume-views" onClick={restoreViewer} aria-label={t.viewer.open(opened().length)} title={t.viewer.open(opened().length)}>
            <Icon name="tabs" /><span>{t.viewer.open(opened().length)}</span>
          </button>
        </Show>
      </Show>
      <Show when={session() || hub.machines.some((m) => m.endpoint)}>
        <div class="workspace-tools" onClick={(event) => { if (event.target.closest("button")) props.dismiss?.(); }}>
          <Show when={active()}>{(current) => <>
            <IconButton icon="fresh" label={t.session.freshTitle} caption={t.session.fresh}
              onClick={() => setDialog({ kind: "fresh", thread: { ...current() } })} />
            <IconButton icon="wake" caption={t.wake.tab} label={t.wake.title} on={showingWakes(current().id)}
              mark={wakeMark()}
              onClick={() => toggleWakes(current().id)} />
          </>}</Show>
          <For each={session() ? groups.filter((group) => !narrow() || group !== "tree") : []}>{(group) => {
            const active = () => !narrow() && !!panel() && groupOf(panel()!) === group;
            return (
              <button type="button" data-panel={group} class={{ on: active() }} title={t.panel.groups[group]}
                aria-label={t.panel.groups[group]} aria-pressed={active() ? "true" : "false"}
                onClick={() => showPanel(active() ? null : panelTarget(group))}>
                <Icon name={TOOLS[group]} /><span>{t.panel.groups[group]}</span>
              </button>
            );
          }}</For>
          <Show when={hub.machines.some((m) => m.endpoint)}>
            <button type="button" title={t.term.name} aria-label={t.term.name}
              onClick={() => setDialog({ kind: "terminal", machineId: machine() ?? undefined })}>
              <Icon name="terminal" /><span>{t.term.name}</span>
            </button>
          </Show>
        </div>
      </Show>
      <Show when={narrow() && paneCount() > 1 && props.dismiss}>
        {(dismiss) => <PaneChoices dismiss={dismiss()} />}
      </Show>
      <Show when={!narrow() && (paneCount() > 1 || canAddPane() || opened().length)}><Layout /></Show>
    </nav>
  );
}
