// First run: join a hub with a pairing code, typed, pasted or read with the
// camera. The code says where the hub is and lets this device in once.

import { createSignal, Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import { join, readCode } from "../lib/pairing";
import { canScan, scanQr } from "../lib/scan";
import { hub, pair } from "../state/hub";
import { t } from "../strings";
import { Button, Field, Weave } from "./ui";

export function Pair(): JSX.Element {
  const [code, setCode] = createSignal("");
  const [problem, setProblem] = createSignal("");
  const [joining, setJoining] = createSignal(false);

  const use = async (text: string) => {
    const read = readCode(text);
    if (!read) return setProblem(t.pair.badCode);
    setProblem("");
    setJoining(true);
    const joined = await join(read);
    setJoining(false);
    if ("token" in joined) return pair({ hub: read.hub, token: joined.token, relay: read.relay?.url });
    const address = `${read.hub.host}:${read.hub.port}`;
    if ("refused" in joined) setProblem(t.pair.rejected(joined.refused));
    else setProblem(read.relay ? t.pair.unreachableRelayed(address) : t.pair.unreachable(address));
  };
  const scan = async () => {
    const seen = await scanQr();
    if (!seen) return;
    setCode(seen);
    void use(seen);
  };

  return (
    <main class="pair">
      <form
        class="pair-card"
        onSubmit={(event) => {
          event.preventDefault();
          void use(code());
        }}
      >
        <div class="pair-brand">
          <Weave />
          <h1>Weft</h1>
        </div>
        <p class="pair-slogan">{t.slogan}</p>
        <Field label={t.pair.code} hint={t.pair.codeHint}>
          <input
            class="pair-code"
            value={code()}
            placeholder="XXXXX-XXXXX-XXXXX-XXXXX"
            onInput={(event) => setCode(event.currentTarget.value)}
            autocapitalize="characters"
            autocomplete="off"
            spellcheck={false}
            required
          />
        </Field>
        <Show when={problem() || (hub.status === "rejected" && t.pair.rejected(hub.reason))}>
          {(text) => <p class="problem">{text()}</p>}
        </Show>
        <div class="form-foot">
          <Show when={canScan}>
            <Button onClick={scan} disabled={joining()}>
              {t.pair.scan}
            </Button>
          </Show>
          <span class="grow" />
          <Button kind="primary" type="submit" disabled={joining()}>
            {joining() ? t.pair.joining : t.pair.submit}
          </Button>
        </div>
      </form>
    </main>
  );
}
