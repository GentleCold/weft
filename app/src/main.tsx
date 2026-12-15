import { render } from "@solidjs/web";

import { App } from "./App";
import { resume } from "./state/hub";
import "@fontsource-variable/jetbrains-mono/wght.css";
import "./styles/theme.css";
import "./styles/app.css";

await resume();
render(() => <App />, document.getElementById("root")!);
