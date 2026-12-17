// One place to change the layout, however many panes fit.
import { For, onCleanup, Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import { byId } from "../lib/list";
import { projectName } from "../lib/names";
import { preparePanel } from "../state/explorer";
import { hub, sessionOf, targetOf } from "../state/hub";
import { showTerminals } from "../state/terminals";
import {
  allPanes, arrangePanes, canArrange, canAddPane, canCompare, canMoveDock, changeMode, closePane,
  dockBelow, groupOf, isFolded, moveDock, movePane, narrow, opened,
  paneCount, paneMode, panel, panelTarget, rail, restoreViewer, selected, setDialog, showPane, showPanel, sidebarHidden,
  split, toggleSidebar, viewing, workMode, type PaneMode, type PanelGroup, type WorkMode,
} from "../state/ui";
import { t } from "../strings";
import { Avatar, ProjectMark } from "./avatar";
import { Switcher } from "./Switcher";
import { Icon, IconButton, type IconName } from "./ui";

const TOOLS: Record<PanelGroup, IconName> = { tree: "folder", git: "branch", memory: "context" };
const MODES: Record<WorkMode, IconName> = { chat: "conversation", compare: "columns", review: "review" };
const ARRANGEMENTS: Record<PaneMode, { icon: IconName; add: string }> = {
  columns: { icon: "columns", add: t.chat.split },
  rows: { icon: "rows", add: t.chat.splitBelow },
};

function Layout() {
  let from = -1;
  const many = () => paneCount() > 1;
  return (
    <div class="pane-layout">
      <Switcher label={many() ? t.chat.paneList(paneCount()) : t.chat.layout} trigger={<>
        <Icon name={ARRANGEMENTS[paneMode()].icon} />
        <span>{t.chat.layoutTab}</span>
        <Show when={many()}><small class="pane-number">{paneCount()}</small></Show>
      </>}>
        {(dismiss) => <>
          <Show when={many()}>
            <div class="pane-choices">
              <For each={allPanes()}>{(id, at) => {
                const name = () => id ? sessionOf(id)?.title || t.side.untitled : t.chat.newPane;
                return (
                  <div class="switch-row">
                    <button type="button" title={t.chat.movePane(name())} draggable="true"
                      aria-current={selected() === id ? "true" : undefined}
                      onClick={() => { dismiss(); showPane(id); }}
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
                      <Show when={sessionOf(id)} fallback={<Icon name="plus" />}>
                        {(one) => <Avatar index={one().avatar} size={20} />}
                      </Show>
                      <span class="switch-name">{name()}</span>
                    </button>
                    <button type="button" class="switch-shut" aria-label={t.viewer.closeOne(name())}
                      onClick={() => { dismiss(); closePane(id); }}><Icon name="close" /></button>
                  </div>
                );
              }}</For>
            </div>
          </Show>
          <div class="arrangements">
            <Show when={many() && canAddPane()}>
              <button type="button" onClick={() => { dismiss(); split(selected()); }}>
                <Icon name="plus" />{t.chat.addPane}
              </button>
            </Show>
            <For each={Object.keys(ARRANGEMENTS) as PaneMode[]}>{(mode) =>
              <Show when={canArrange(mode) && (many() || canAddPane())}>
                <button type="button" aria-pressed={many() ? mode === paneMode() ? "true" : "false" : undefined}
                  onClick={() => { dismiss(); if (many()) arrangePanes(mode); else split(selected(), null, mode); }}>
                  <Icon name={ARRANGEMENTS[mode].icon} />{many() ? t.chat[mode] : ARRANGEMENTS[mode].add}
                  <Show when={many() && mode === paneMode()}><Icon name="check" /></Show>
                </button>
              </Show>
            }</For>
          </div>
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

export function WorkspaceBar(props: { children?: JSX.Element; dismiss?: () => void }): JSX.Element {
  const session = () => sessionOf(selected());
  const groups = Object.keys(TOOLS) as PanelGroup[];
  const project = () => byId(hub.projects, session()?.project_id);
  const machine = () => selected() && targetOf(selected()!)?.machineId;
  let intent: number | undefined;
  const cancel = () => window.clearTimeout(intent);
  const prepare = (group: PanelGroup) => {
    cancel();
    const id = selected();
    const tab = panelTarget(group);
    if (id && (tab === "tree" || tab === "git")) {
      intent = window.setTimeout(() => preparePanel(id, tab), 110);
    }
  };
  onCleanup(cancel);
  return (
    <nav class="workspace-bar" aria-label={t.panel.title}>
      <Show when={!narrow()}>
        <Show when={sidebarHidden() && !rail()}>
          <IconButton icon="sidebar" label={t.side.show} onClick={toggleSidebar} />
          <IconButton icon="search" label={t.search.open} onClick={() => setDialog({ kind: "search" })} />
          <IconButton icon="sliders" label={t.side.settings} onClick={() => setDialog({ kind: "settings" })} />
        </Show>
        <Show when={project() && (sidebarHidden() || paneCount() > 1 ||
          isFolded(project()!.id) || isFolded(project()!.machine_id))}>
          <span class="workspace-name" title={session()?.cwd}>
            <ProjectMark id={project()!.id} size={24} /><strong>{projectName(project()!)}</strong>
          </span>
        </Show>
        <Show when={paneCount() > 1 || canAddPane() || opened().length}><Layout /></Show>
        <span class="grow" />
        <Show when={opened().length && !viewing()}>
          <button type="button" class="resume-views" onClick={restoreViewer} title={t.viewer.open(opened().length)}>
            <Icon name="tabs" /><span>{t.viewer.open(opened().length)}</span>
          </button>
        </Show>
      </Show>
      <Show when={session()}>
        <div class="workspace-tools" onClick={(event) => { if (event.target.closest("button")) props.dismiss?.(); }}>
          {props.children}
          <For each={groups.filter((group) => !narrow() || group !== "tree")}>{(group) => {
            const active = () => !narrow() && !!panel() && groupOf(panel()!) === group;
            return (
              <button type="button" data-panel={group} class={{ on: active() }} title={t.panel.groups[group]}
                aria-label={t.panel.groups[group]} aria-pressed={active() ? "true" : "false"}
                onPointerEnter={() => prepare(group)} onPointerLeave={cancel} onPointerDown={cancel}
                onClick={() => showPanel(active() ? null : panelTarget(group))}>
                <Icon name={TOOLS[group]} /><span>{t.panel.groups[group]}</span>
              </button>
            );
          }}</For>
          <Show when={!narrow() && (rail() || sidebarHidden())}>
            <button type="button" title={t.term.name} aria-label={t.term.name} disabled={!machine()}
              onClick={() => { const id = machine(); if (id) showTerminals(id); }}>
              <Icon name="terminal" /><span>{t.term.name}</span>
            </button>
          </Show>
        </div>
      </Show>
    </nav>
  );
}
