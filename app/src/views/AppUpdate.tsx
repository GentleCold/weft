// The newer release of this app, and the button that takes it.

import { createSignal, Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import { ios } from "../lib/device";
import { reasonOf } from "../lib/format";
import { openExternal } from "../lib/markdown";
import { install, updates } from "../lib/update";
import { appUpdate } from "../state/update";
import { t } from "../strings";
import { Button } from "./ui";

/** Shows while this app is older than the newest release it knows of. The
 *  desktop app replaces itself and starts again; a phone downloads the
 *  package for the system to install. When that fails, the release's page
 *  is one step away. */
export function AppUpdate(): JSX.Element {
  // How much of the new version has been downloaded, from 0 to 1; null
  // while none is being fetched.
  const [fetched, setFetched] = createSignal<number | null>(null);
  const [problem, setProblem] = createSignal("");
  const update = async () => {
    setProblem("");
    setFetched(0);
    try {
      if (!(await install(setFetched))) setProblem(t.update.nothing);
    } catch (error) {
      setProblem(t.update.failed(reasonOf(error)));
    }
    setFetched(null);
  };
  return (
    <Show when={appUpdate()}>
      {(release) => (
        <>
          <div class="form-foot">
            <span class="chip chip-on">{t.update.available(release().version)}</span>
            <span class="grow" />
            <Show
              when={updates === "self"}
              fallback={
                <Button kind="primary" onClick={() => openExternal(ios ? release().page : release().apk)}>
                  {ios ? t.update.page : t.update.download}
                </Button>
              }
            >
              <Button kind="primary" onClick={update} disabled={fetched() !== null}>
                {fetched() === null ? t.update.install : t.update.fetching(Math.round((fetched() ?? 0) * 100))}
              </Button>
            </Show>
          </div>
          <Show when={updates === "package"}>
              <p class="muted">{ios ? t.update.signHint : t.update.downloadHint}</p>
          </Show>
          <Show when={problem()}>
            {(text) => (
              <div class="form-foot">
                <p class="problem">{text()}</p>
                <span class="grow" />
                <Button onClick={() => openExternal(release().page)}>{t.update.page}</Button>
              </div>
            )}
          </Show>
        </>
      )}
    </Show>
  );
}
