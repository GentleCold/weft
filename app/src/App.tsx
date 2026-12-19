import { createEffect, createSignal, onSettled, Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import { followNotifications } from "./lib/notify";
import { dragHints } from "./lib/drag";
import { followKeyboard } from "./lib/device";
import { hub, leaving } from "./state/hub";
import { replacing } from "./state/pairing";
import { asking, dialog, revealSession, setDialog, setViewport } from "./state/ui";
import { DeviceApproval } from "./views/DeviceApproval";
import { Connecting, Leaving, Pair } from "./views/Pair";
import { Workbench } from "./views/Workbench";

export function App(): JSX.Element {
  onSettled(() => followKeyboard(setViewport));
  onSettled(dragHints);
  const [notice, setNotice] = createSignal<string | null>(null);
  followNotifications(setNotice);
  createEffect(() => {
    const id = notice();
    if (!id || asking() || (dialog() && dialog()?.kind !== "loom")) return;
    if (hub.sessions.some((session) => session.id === id)) return id;
    return hub.loaded && hub.status === "online" ? null : undefined;
  }, (id) => {
    if (id === undefined) return;
    if (id) {
      if (dialog()?.kind === "loom") setDialog(null);
      revealSession(id);
    }
    setNotice(null);
  });
  return (
    <Show when={leaving() === undefined} fallback={<Leaving />}>
      <Show when={hub.pairing && hub.status !== "rejected"} fallback={<Pair />}>
        <Show when={hub.status !== "online" && !hub.loaded ? replacing() : undefined} keyed
          fallback={<><Workbench /><DeviceApproval /></>}>
          {(previous) => <Connecting previous={previous} />}
        </Show>
      </Show>
    </Show>
  );
}
