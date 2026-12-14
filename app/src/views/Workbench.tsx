// The main screen: sessions on the left, beside them the ones that are open,
// side by side, then the files and diffs the viewer has open, and, when
// asked for, the panel about the machine of the session the user is in. A
// narrow window shows one of them at a time.

import { For, Match, onSettled, Show, Switch } from "solid-js";
import type { JSX } from "@solidjs/web";

import { byId } from "../lib/list";
import { followBack } from "../state/back";
import { hub } from "../state/hub";
import { showTerminals } from "../state/terminals";
import {
  asking,
  dialog,
  evenPanes,
  pane,
  PANE_MIN,
  panel,
  resize,
  selected,
  setDialog,
  setZoomed,
  shares,
  shown,
  sideWidths,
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
import { Viewer } from "./Viewer";
import { Zoom } from "./Zoom";

/** The line between the pane at `at` on screen and the one to its right.
 *  Dragging it moves it, as far as both panes stay of use; a double click
 *  gives every pane the same width again. */
function PaneLine(props: { at: number }): JSX.Element {
  return (
    <DragLine
      title={t.chat.resizePane}
      edge={(line) => line.nextElementSibling!.getBoundingClientRect().left}
      onMove={(line, x, keep) => {
        const left = line.previousElementSibling!.getBoundingClientRect().left;
        const both = line.nextElementSibling!.getBoundingClientRect().right - left;
        const least = PANE_MIN / both;
        resize(props.at, Math.min(Math.max((x - left) / both, least), Math.max(least, 1 - least)), keep);
      }}
      onReset={evenPanes}
    />
  );
}

export function Workbench(): JSX.Element {
  followBack();
  const close = () => setDialog(null);
  // Ctrl or Cmd with K opens the search from anywhere, and Ctrl with ` the
  // terminals of the session the user is in.
  onSettled(() => {
    const onKey = (event: KeyboardEvent) => {
      const held = (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey;
      if (!held) return;
      const session = selected();
      if (event.ctrlKey && event.key === "`" && session) {
        event.preventDefault();
        return void showTerminals(session);
      }
      // In a terminal, Ctrl with K is the shell's.
      const typed = event.ctrlKey && event.target instanceof Element && event.target.closest(".term");
      if (event.key.toLowerCase() !== "k" || typed) return;
      event.preventDefault();
      setDialog({ kind: "search" });
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });
  /** The session the panel is about: the one the user is in, while it exists. */
  const panelFor = () => (panel() ? byId(hub.sessions, selected() ?? undefined)?.id : undefined);
  return (
    <div
      class="workbench"
      data-pane={pane()}
      style={{ "--dock": `${sideWidths().dock}px`, "--panel": `${panelFor() ? sideWidths().panel : 0}px` }}
    >
      <Sidebar />
      <div class={{ panes: true, split: shown().length > 1 }}>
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
        <Match when={dialog()?.kind === "settings"}>
          <SettingsDialog onClose={close} />
        </Match>
        <Match when={dialog()?.kind === "local" && dialog()} keyed>
          {(open) => open.kind === "local" && <CliSessions bot={open.bot} onClose={close} />}
        </Match>
        <Match when={dialog()?.kind === "search"}>
          <Search onClose={close} />
        </Match>
        <Match when={dialog()?.kind === "project" && dialog()} keyed>
          {(open) => <ProjectDialog project={open.kind === "project" ? open.project : null} onClose={close} />}
        </Match>
        <Match when={dialog()?.kind === "bot" && dialog()} keyed>
          {(open) => (
            <Show when={open.kind === "bot" && open}>
              {(bot) => <BotDialog bot={bot().bot} projectId={bot().projectId} onClose={close} />}
            </Show>
          )}
        </Match>
        <Match when={dialog()?.kind === "session" && dialog()} keyed>
          {(open) => (
            <Show when={open.kind === "session" && open.bot}>
              {(bot) => <SessionDialog bot={bot()} onClose={close} />}
            </Show>
          )}
        </Match>
      </Switch>
      <Show when={asking()} keyed>
        {(ask) => <Confirm text={ask.text} action={ask.action} onSettle={ask.settle} />}
      </Show>
      <Show when={zoomed()} keyed>
        {(shown) => <Zoom zoomed={shown} onClose={() => setZoomed(null)} />}
      </Show>
    </div>
  );
}
