// First run: point this device at a hub.

import { createSignal, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { parseAddress } from "../lib/address";
import { hub, pair } from "../state/hub";
import { t } from "../strings";
import { Button, Field, Weave } from "./ui";

export function Pair(): JSX.Element {
  // After a refused pairing the address is kept, so only the token is retyped.
  const [address, setAddress] = createSignal(
    untrack(() => (hub.pairing ? `${hub.pairing.hub.host}:${hub.pairing.hub.port}` : "")),
  );
  const [token, setToken] = createSignal("");
  const [problem, setProblem] = createSignal("");

  const submit = (event: SubmitEvent) => {
    event.preventDefault();
    const parsed = parseAddress(address());
    if (!parsed) return setProblem(t.pair.badAddress);
    setProblem("");
    pair({ hub: parsed, token: token().trim() });
  };

  return (
    <main class="pair">
      <form class="pair-card" onSubmit={submit}>
        <div class="pair-brand">
          <Weave />
          <h1>Weft</h1>
        </div>
        <p class="pair-slogan">{t.slogan}</p>
        <Field label={t.pair.address} hint={t.pair.addressHint}>
          <input
            value={address()}
            onInput={(event) => setAddress(event.currentTarget.value)}
            autocapitalize="off"
            autocomplete="off"
            spellcheck={false}
            required
          />
        </Field>
        <Field label={t.pair.token} hint={t.pair.tokenHint}>
          <input
            type="password"
            value={token()}
            onInput={(event) => setToken(event.currentTarget.value)}
            autocomplete="off"
            required
          />
        </Field>
        <Show when={problem() || (hub.status === "rejected" && t.pair.rejected(hub.reason))}>
          {(text) => <p class="problem">{text()}</p>}
        </Show>
        <Button kind="primary" type="submit">
          {t.pair.submit}
        </Button>
      </form>
    </main>
  );
}
