// The main screen: sessions on the left, beside them the ones that are open,
// side by side, then the files and diffs the viewer has open, and, when
// asked for, the panel about the machine of the session the user is in. A
// narrow window shows one of them at a time.

import { For, Match, onSettled, Show, Switch } from "solid-js";
import type { JSX } from "@solidjs/web";

import { byId } from "../lib/list";
import { followBack } from "../state/back";
import { hub, hubError, setHubError, targetOf } from "../state/hub";
import { showTerminals } from "../state/terminals";
import {
  asking,
  dialog,
  dockBelow,
  evenPanes,
  pane,
  PANE_MIN,
  PANE_HEIGHT,
  stacked,
  panel,
  resize,
  selected,
  setDialog,
  setZoomed,
  shares,
  shown,
  sideWidths,
  sidebarHidden,
  toggleSidebar,
  narrow,
  viewing,
  zoomed,
} from "../state/ui";
import { t } from "../strings";
import { BotDialog } from "./BotDialog";
import { Chat } from "./Chat";
import { CliSessions } from "./CliSessions";
import { Panel } from "./Panel";
import { ProjectDialog } from "./ProjectDialog";
import { Search } from "./Search";
import { SessionDialog } from "./SessionDialog";
import { SettingsDialog } from "./SettingsDialog";
import { Sidebar } from "./Sidebar";
import { Confirm, DragLine } from "./ui";
import { TrashDialog } from "./TrashDialog";
import { Viewer } from "./Viewer";
import { Zoom } from "./Zoom";

/** The line between the pane at `at` on screen and the one to its right.
 *  Dragging it moves it, as far as both panes stay of use; a double click
 *  gives every pane the same width again. */
function PaneLine(props: { at: number }): JSX.Element {
  return (
    <DragLine
      title={t.chat.resizePane}
      horizontal={stacked()}
      edge={(line) => line.nextElementSibling!.getBoundingClientRect()[stacked() ? "top" : "left"]}
      onMove={(line, position, keep) => {
        const from = line.previousElementSibling!.getBoundingClientRect()[stacked() ? "top" : "left"];
        const both = line.nextElementSibling!.getBoundingClientRect()[stacked() ? "bottom" : "right"] - from;
        const least = Math.min(0.5, (stacked() ? PANE_HEIGHT : PANE_MIN) / both);
        resize(props.at, Math.min(Math.max((position - from) / both, least), 1 - least), keep);
      }}
      onReset={evenPanes}
    />
  );
}

export function Workbench(): JSX.Element {
  followBack();
  const close = () => setDialog(null);
  onSettled(() => {
    const onKey = (event: KeyboardEvent) => {
      const held = (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey;
      if (!held) return;
      if (event.key.toLowerCase() === "b" && !narrow() && !dialog() && !asking() && !zoomed() &&
          !(event.target as Element)?.closest?.(".term, input, textarea, [contenteditable]")) {
        event.preventDefault();
        return toggleSidebar();
      }
      const session = selected();
      if (event.isComposing || asking() || zoomed()) return;
      if (event.ctrlKey && event.key === "`" && !dialog()) {
        event.preventDefault();
        const tab = viewing();
        const machineId = tab?.kind === "terminal" ? tab.machineId : session ? targetOf(session)?.machineId : undefined;
        const target = machineId ?? hub.machines.find((machine) => machine.online)?.id;
        if (target) showTerminals(target);
        return;
      }
      // In a terminal, Ctrl with K is the shell's.
      const typed = event.target instanceof Element && event.target.closest(".term, .term-command");
      if (!["k", "f"].includes(event.key.toLowerCase()) || typed || dialog()) return;
      event.preventDefault();
      if (event.key.toLowerCase() === "f" && !(event.target as Element)?.closest?.(".composer")) {
        const find = document.querySelector<HTMLButtonElement>(".dock-view:not([hidden]) .code-find");
        if (find) return find.click();
      }
      setDialog({ kind: "search" });
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });
  /** The session the panel is about: the one the user is in, while it exists. */
  const panelFor = () => (panel() ? byId(hub.sessions, selected() ?? undefined)?.id : undefined);
  return (
    <div
      class={{ workbench: true, collapsed: sidebarHidden(), below: dockBelow() && !!viewing() }}
      data-pane={pane()}
      style={{
        "--dock": `${sideWidths().dock}px`,
        "--lower": `${sideWidths().lower}px`,
        "--panel": `${panelFor() ? sideWidths().panel : 0}px`,
      }}
    >
      <Sidebar />
      <div class={{ panes: true, split: shown().length > 1, stacked: stacked() }}>
        <For each={shown()}>
          {(session, at) => (
            <>
              <Show when={at() > 0}>
                <PaneLine at={at() - 1} />
              </Show>
              <Chat session={session} share={shares()[at()] ?? 1} />
            </>
          )}
        </For>
      </div>
      <Show when={viewing()}>
        <Viewer />
      </Show>
      <Show when={panelFor()} keyed>
        {(sessionId) => <Panel sessionId={sessionId} />}
      </Show>
      <Switch>
        <Match when={dialog()?.kind === "trash"}>
          <TrashDialog onClose={close} />
        </Match>
        <Match when={dialog()?.kind === "settings"}>
          <SettingsDialog onClose={close} />
        </Match>
        <Match when={dialog()?.kind === "local" && dialog()} keyed>
          {(open) => open.kind === "local" && <CliSessions bot={open.bot} project={open.project} onClose={close} />}
        </Match>
        <Match when={dialog()?.kind === "search"}>
          <Search onClose={close} />
        </Match>
        <Match when={dialog()?.kind === "project" && dialog()} keyed>
          {(open) => open.kind === "project" && <ProjectDialog machineId={open.machineId} project={open.project} onClose={close} />}
        </Match>
        <Match when={dialog()?.kind === "bot" && dialog()} keyed>
          {(open) => (
            <Show when={open.kind === "bot" && open}>
              {(bot) => <BotDialog bot={bot().bot} cli={bot().cli} machineId={bot().machineId} onClose={close} />}
            </Show>
          )}
        </Match>
        <Match when={dialog()?.kind === "session" && dialog()} keyed>
          {(open) => open.kind === "session" &&
            <SessionDialog project={open.project} bot={open.bot} onClose={close} />}
        </Match>
      </Switch>
      <Show when={hubError()}>
        <button type="button" class="hub-error" onClick={() => setHubError("")}>
          {hubError().startsWith("stop running") ? t.trash.busy : hubError().includes("changed") ? t.trash.changed : hubError()}
          <span> ×</span>
        </button>
      </Show>
      <Show when={asking()} keyed>
        {(ask) => <Confirm text={ask.text} action={ask.action} onSettle={ask.settle} />}
      </Show>
      <Show when={zoomed()} keyed>
        {(shown) => <Zoom zoomed={shown} onClose={() => setZoomed(null)} />}
      </Show>
    </div>
  );
}
