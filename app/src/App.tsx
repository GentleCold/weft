import { Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import { hub } from "./state/hub";
import { Pair } from "./views/Pair";
import { Workbench } from "./views/Workbench";

export function App(): JSX.Element {
  return (
    <Show when={hub.pairing && hub.status !== "rejected"} fallback={<Pair />}>
      <Workbench />
    </Show>
  );
}
