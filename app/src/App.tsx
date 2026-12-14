import { createEffect, createSignal, Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import { followNotifications } from "./lib/notify";
import { hub } from "./state/hub";
import { asking, dialog, revealSession } from "./state/ui";
import { Pair } from "./views/Pair";
import { Workbench } from "./views/Workbench";

export function App(): JSX.Element {
  const [notice, setNotice] = createSignal<string | null>(null);
  followNotifications(setNotice);
  createEffect(() => {
    const id = notice();
    if (!id || dialog() || asking()) return;
    if (hub.sessions.some((session) => session.id === id)) return id;
    return hub.loaded && hub.status === "online" ? null : undefined;
  }, (id) => {
    if (id === undefined) return;
    if (id) revealSession(id);
    setNotice(null);
  });
  return (
    <Show when={hub.pairing && hub.status !== "rejected"} fallback={<Pair />}>
      <Workbench />
    </Show>
  );
}
