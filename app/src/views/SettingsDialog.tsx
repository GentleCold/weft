// The global provider, the machines, and this device's pairing.

import { createSignal, For, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { hub, listModels, setProvider, unpair } from "../state/hub";
import { t } from "../strings";
import { Button, CliChip, Dialog, Field } from "./ui";

export function SettingsDialog(props: { onClose: () => void }): JSX.Element {
  const [baseUrl, setBaseUrl] = createSignal(untrack(() => hub.provider.base_url));
  const [apiKey, setApiKey] = createSignal("");
  // What the last save or model check had to say.
  const [outcome, setOutcome] = createSignal({ text: "", failed: false });
  const report = (text: string, failed = false) => setOutcome({ text, failed });
  const save = (event: SubmitEvent) => {
    event.preventDefault();
    setProvider(baseUrl().trim(), apiKey().trim() || null);
    setApiKey("");
    report(t.settings.saved);
  };
  const check = () => {
    report("");
    listModels()
      .then((models) => report(t.settings.models(models.length)))
      .catch((error: Error) => report(t.bot.modelsFailed(error.message), true));
  };
  const leave = () => {
    if (window.confirm(t.settings.unpairConfirm)) unpair();
  };

  return (
    <Dialog title={t.settings.title} onClose={props.onClose}>
      <form class="form" onSubmit={save}>
        <h3>{t.settings.provider}</h3>
        <p class="muted">{t.settings.providerHint}</p>
        <Field label={t.settings.baseUrl} hint={t.settings.baseUrlHint}>
          <input
            value={baseUrl()}
            onInput={(event) => setBaseUrl(event.currentTarget.value)}
            inputmode="url"
            autocapitalize="off"
            spellcheck={false}
          />
        </Field>
        <Field label={t.settings.apiKey}>
          <input
            type="password"
            value={apiKey()}
            placeholder={hub.provider.key_set ? t.settings.apiKeySet : t.settings.apiKeyUnset}
            onInput={(event) => setApiKey(event.currentTarget.value)}
            autocomplete="off"
          />
        </Field>
        <Show when={outcome().text}>
          <p class={outcome().failed ? "problem" : "muted"}>{outcome().text}</p>
        </Show>
        <footer class="form-foot">
          <Button onClick={check} disabled={!hub.provider.key_set}>
            {t.settings.test}
          </Button>
          <span class="grow" />
          <Button kind="primary" type="submit">
            {t.settings.save}
          </Button>
        </footer>
      </form>

      <h3>{t.settings.machines}</h3>
      <ul class="machines">
        <For each={hub.machines} fallback={<li class="muted">{t.side.noMachines}</li>}>
          {(machine) => (
            <li>
              <strong>{machine.name}</strong>
              <span class={{ chip: true, "chip-off": !machine.online }}>
                {machine.online ? t.settings.online : t.settings.offline}
              </span>
              <span class="muted">
                {machine.os} · weftd {machine.version}
              </span>
              <span class="grow" />
              <For each={machine.clis}>{(cli) => <CliChip cli={cli} />}</For>
            </li>
          )}
        </For>
      </ul>

      <h3>{t.settings.hub}</h3>
      <div class="form-foot">
        <code>
          {hub.pairing?.hub.host}:{hub.pairing?.hub.port}
        </code>
        <span class="grow" />
        <Button kind="danger" onClick={leave}>
          {t.settings.unpair}
        </Button>
      </div>
    </Dialog>
  );
}
