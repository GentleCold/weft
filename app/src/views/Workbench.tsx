// The main screen: sessions on the left, the selected one on the right. A
// narrow window shows one of the two at a time.

import { Match, Show, Switch } from "solid-js";
import type { JSX } from "@solidjs/web";

import { hub } from "../state/hub";
import { dialog, pane, setDialog } from "../state/ui";
import { t } from "../strings";
import { BotDialog } from "./BotDialog";
import { Chat } from "./Chat";
import { SettingsDialog } from "./SettingsDialog";
import { Sidebar } from "./Sidebar";

export function Workbench(): JSX.Element {
  const close = () => setDialog(null);
  return (
    <div class="workbench" data-pane={pane()}>
      <Sidebar />
      <Chat />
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
      </Switch>
    </div>
  );
}
