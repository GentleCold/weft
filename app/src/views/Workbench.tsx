// The main screen: sessions on the left, beside them the ones that are open,
// side by side, and, when asked for, the panel about the machine of the
// one the user is in. A narrow window shows one of the three at a time.

import { createSignal, For, Match, Show, Switch } from "solid-js";
import type { JSX } from "@solidjs/web";

import { byId } from "../lib/list";
import { hub } from "../state/hub";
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
  setViewing,
  shares,
  shown,
  viewing,
} from "../state/ui";
import { t } from "../strings";
import { BotDialog } from "./BotDialog";
import { Chat } from "./Chat";
import { Panel } from "./Panel";
import { SessionDialog } from "./SessionDialog";
import { SettingsDialog } from "./SettingsDialog";
import { Sidebar } from "./Sidebar";
import { Confirm } from "./ui";
import { Viewer } from "./Viewer";

/** The line between the pane at `at` on screen and the one to its right.
 *  Dragging it moves it, as far as both panes stay of use; a double click
 *  gives every pane the same width again. */
function PaneLine(props: { at: number }): JSX.Element {
  let line!: HTMLDivElement;
  // How far from the line it was taken hold of.
  let grip = 0;
  const [dragging, setDragging] = createSignal(false);
  const edge = () => line.nextElementSibling!.getBoundingClientRect().left;
  const move = (event: PointerEvent, keep: boolean) => {
    const left = line.previousElementSibling!.getBoundingClientRect();
    const both = line.nextElementSibling!.getBoundingClientRect().right - left.left;
    const least = PANE_MIN / both;
    const part = (event.clientX - grip - left.left) / both;
    resize(props.at, Math.min(Math.max(part, least), Math.max(least, 1 - least)), keep);
  };
  return (
    <div
      ref={line}
      class={{ "pane-line": true, dragging: dragging() }}
      role="separator"
      aria-orientation="vertical"
      title={t.chat.resizePane}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        grip = event.clientX - edge();
        line.setPointerCapture(event.pointerId);
        setDragging(true);
      }}
      onPointerMove={(event) => line.hasPointerCapture(event.pointerId) && move(event, false)}
      onPointerUp={(event) => line.hasPointerCapture(event.pointerId) && move(event, true)}
      onLostPointerCapture={() => setDragging(false)}
      onDblClick={evenPanes}
    />
  );
}

export function Workbench(): JSX.Element {
  const close = () => setDialog(null);
  /** The session the panel is about: the one the user is in, while it exists. */
  const panelFor = () => (panel() ? byId(hub.sessions, selected() ?? undefined)?.id : undefined);
  return (
    <div class={{ workbench: true, "with-panel": !!panelFor() }} data-pane={pane()}>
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
      <Show when={panelFor()} keyed>
        {(sessionId) => <Panel sessionId={sessionId} />}
      </Show>
      <Show when={hub.status !== "online" && hub.loaded}>
        <div class="banner" role="status">
          {t.link.hubOffline}
        </div>
      </Show>
      <Switch>
        <Match when={dialog()?.kind === "settings"}>
          <SettingsDialog onClose={close} />
        </Match>
        <Match when={dialog()?.kind === "bot" && dialog()} keyed>
          {(open) => <BotDialog bot={open.kind === "bot" ? open.bot : null} onClose={close} />}
        </Match>
        <Match when={dialog()?.kind === "session" && dialog()} keyed>
          {(open) => (
            <Show when={open.kind === "session" && open.bot}>
              {(bot) => <SessionDialog bot={bot()} onClose={close} />}
            </Show>
          )}
        </Match>
      </Switch>
      <Show when={viewing()} keyed>
        {(shown) => <Viewer viewing={shown} onClose={() => setViewing(null)} />}
      </Show>
      <Show when={asking()} keyed>
        {(ask) => <Confirm text={ask.text} action={ask.action} onSettle={ask.settle} />}
      </Show>
    </div>
  );
}
