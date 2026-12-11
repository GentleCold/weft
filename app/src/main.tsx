import { render } from "@solidjs/web";

import { App } from "./App";
import { resume } from "./state/hub";
import "./styles/theme.css";
import "./styles/app.css";

resume();
render(() => <App />, document.getElementById("root")!);
