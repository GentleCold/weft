// The main screen: sessions on the left, beside them the ones that are open,
// side by side, and, when asked for, the panel about the machine of the
// one the user is in. A narrow window shows one of the three at a time.

import { For, Match, Show, Switch } from "solid-js";
import type { JSX } from "@solidjs/web";

import { byId } from "../lib/list";
import { hub } from "../state/hub";
import { asking, dialog, pane, panel, selected, setDialog, setViewing, shown, viewing } from "../state/ui";
import { t } from "../strings";
import { BotDialog } from "./BotDialog";
import { Chat } from "./Chat";
import { Panel } from "./Panel";
import { SessionDialog } from "./SessionDialog";
import { SettingsDialog } from "./SettingsDialog";
import { Sidebar } from "./Sidebar";
import { Confirm } from "./ui";
import { Viewer } from "./Viewer";

export function Workbench(): JSX.Element {
  const close = () => setDialog(null);
  /** The session the panel is about: the one the user is in, while it exists. */
  const panelFor = () => (panel() ? byId(hub.sessions, selected() ?? undefined)?.id : undefined);
  return (
    <div class={{ workbench: true, "with-panel": !!panelFor() }} data-pane={pane()}>
      <Sidebar />
      <div class={{ panes: true, split: shown().length > 1 }}>
        <For each={shown()}>{(session) => <Chat session={session} />}</For>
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
