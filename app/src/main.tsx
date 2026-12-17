import { createSignal, Show } from "solid-js";
import { cacheBlocked } from "./lib/cache";
import { t } from "./strings";
import { render } from "@solidjs/web";

import { ContextMenu } from "./views/ContextMenu";
import { App } from "./App";
import { resume } from "./state/hub";
import "@fontsource-variable/jetbrains-mono/wght.css";
import "./styles/theme.css";
import "./styles/app.css";

const [ready, setReady] = createSignal(false);
render(() => <>
  <ContextMenu />
  <Show when={ready()}><App /></Show>
  <Show when={cacheBlocked()}><div class="pair" role="status"><p>{t.settings.cacheBlocked}</p></div></Show>
</>, document.getElementById("root")!);
await resume();
setReady(true);
