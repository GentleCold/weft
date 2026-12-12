// The global provider, notifications, the machines, and this device's
// pairing.

import { createSignal, For, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { allowed } from "../lib/notify";
import { hub, listModels, setProvider, setPush, testPush, unpair } from "../state/hub";
import { confirm } from "../state/ui";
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
  const leave = async () => {
    if (await confirm(t.settings.unpairConfirm, t.settings.unpair)) unpair();
  };

  // Whether this device may show notifications; null until the system said.
  const [notices, setNotices] = createSignal<boolean | null>(null);
  const [refused, setRefused] = createSignal(false);
  void allowed(false).then(setNotices);
  const allow = async () => {
    const granted = await allowed(true);
    setNotices(granted);
    setRefused(!granted);
  };
  const [pushUrl, setPushUrl] = createSignal(untrack(() => hub.push));
  const [pushOutcome, setPushOutcome] = createSignal({ text: "", failed: false });
  const savePush = (event: SubmitEvent) => {
    event.preventDefault();
    const url = pushUrl().trim();
    if (url && !/^https?:\/\//.test(url)) return setPushOutcome({ text: t.settings.pushBadAddress, failed: true });
    setPush(url);
    setPushOutcome({ text: t.settings.saved, failed: false });
  };
  const tryPush = () => {
    setPushOutcome({ text: "", failed: false });
    testPush()
      .then(() => setPushOutcome({ text: t.settings.pushSent, failed: false }))
      .catch((error: Error) => setPushOutcome({ text: t.settings.pushFailed(error.message), failed: true }));
  };

  return (
    <Dialog title={t.settings.title} onClose={props.onClose}>
      <form class="form section" onSubmit={save}>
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

      <form class="form section" onSubmit={savePush}>
        <h3>{t.settings.notices}</h3>
        <p class="muted">{t.settings.noticesHint}</p>
        <div class="form-foot">
          <span>{t.settings.thisDevice}</span>
          <Show when={notices() !== null}>
            <span class={{ chip: true, "chip-off": !notices() }}>
              {notices() ? t.settings.noticesOn : t.settings.noticesOff}
            </span>
          </Show>
          <span class="grow" />
          <Show when={notices() === false}>
            <Button onClick={allow}>{t.settings.noticesAllow}</Button>
          </Show>
        </div>
        <Show when={refused()}>
          <p class="problem">{t.settings.noticesRefused}</p>
        </Show>
        <Field label={t.settings.push} hint={t.settings.pushHint}>
          <input
            value={pushUrl()}
            onInput={(event) => setPushUrl(event.currentTarget.value)}
            inputmode="url"
            autocapitalize="off"
            spellcheck={false}
          />
        </Field>
        <Show when={pushOutcome().text}>
          <p class={pushOutcome().failed ? "problem" : "muted"}>{pushOutcome().text}</p>
        </Show>
        <footer class="form-foot">
          <Button onClick={tryPush} disabled={!hub.push}>
            {t.settings.pushTest}
          </Button>
          <span class="grow" />
          <Button kind="primary" type="submit">
            {t.settings.save}
          </Button>
        </footer>
      </form>

      <section class="form section">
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
      </section>

      <section class="form section">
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
      </section>
    </Dialog>
  );
}
