// The global provider, notifications, the machines, and this device's
// pairing.

import { createSignal, For, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { openExternal } from "../lib/markdown";
import { allowed } from "../lib/notify";
import { bareRelay } from "../lib/tunnel";
import { install, updates } from "../lib/update";
import { hub, listModels, newPairing, setProvider, setPush, testPush, unpair } from "../state/hub";
import { confirm } from "../state/ui";
import { appUpdate, behind, ownVersion } from "../state/update";
import { t } from "../strings";
import { JoinCommand } from "./JoinCommand";
import { Button, CliChip, Dialog, Field, QrCode } from "./ui";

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
  // The code that lets one more device in, shown until it runs out.
  const [invite, setInvite] = createSignal<{ code: string; qr: string[]; seconds: number } | null>(null);
  const [inviteProblem, setInviteProblem] = createSignal("");
  const addDevice = async () => {
    setInviteProblem("");
    try {
      const made = await newPairing();
      setInvite(made);
      window.setTimeout(() => invite() === made && setInvite(null), made.seconds * 1000);
    } catch (error) {
      setInviteProblem(t.settings.addDeviceFailed(error instanceof Error ? error.message : String(error)));
    }
  };
  // The command for one more machine, in view while there is none.
  const [joining, setJoining] = createSignal(untrack(() => hub.machines.length === 0));
  // How much of the new version has been downloaded, from 0 to 1; null
  // while none is being fetched.
  const [fetched, setFetched] = createSignal<number | null>(null);
  const [updateProblem, setUpdateProblem] = createSignal("");
  const update = async () => {
    setUpdateProblem("");
    setFetched(0);
    try {
      if (!(await install(setFetched))) setUpdateProblem(t.update.nothing);
    } catch (error) {
      setUpdateProblem(t.update.failed(error instanceof Error ? error.message : String(error)));
    }
    setFetched(null);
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
            class="mono"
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
            class="mono"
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
          <For each={hub.machines} fallback={<li class="muted">{t.settings.noMachines}</li>}>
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
        <Show
          when={joining()}
          fallback={
            <div class="form-foot">
              <span class="grow" />
              <Button onClick={() => setJoining(true)}>{t.settings.addMachine}</Button>
            </div>
          }
        >
          <p class="muted">{t.settings.addMachineHint}</p>
          <JoinCommand />
        </Show>
      </section>

      <section class="form section">
        <h3>{t.settings.hub}</h3>
        <div class="form-foot">
          <code>{bareRelay(hub.pairing?.relay ?? "")}</code>
          <span class="grow" />
          <Button onClick={addDevice}>{t.settings.addDevice}</Button>
          <Button kind="danger" onClick={leave}>
            {t.settings.unpair}
          </Button>
        </div>
        <Show when={t.settings.versions(hub.version, ownVersion())}>
          {(text) => <p class="muted">{text()}</p>}
        </Show>
        <Show when={appUpdate()}>
          {(release) => (
            <>
              <div class="form-foot">
                <span class="chip chip-new">{t.update.available(release().version)}</span>
                <span class="grow" />
                <Show
                  when={updates === "self"}
                  fallback={
                    <Button kind="primary" onClick={() => openExternal(release().apk)}>
                      {t.update.download}
                    </Button>
                  }
                >
                  <Button kind="primary" onClick={update} disabled={fetched() !== null}>
                    {fetched() === null ? t.update.install : t.update.fetching(Math.round((fetched() ?? 0) * 100))}
                  </Button>
                </Show>
              </div>
              <Show when={updates === "package"}>
                <p class="muted">{t.update.downloadHint}</p>
              </Show>
              <Show when={updateProblem()}>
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
        <Show when={behind().length > 0}>
          <p class="muted">
            {t.update.behind(
              behind().map((entry) => `${entry.name} ${entry.version}`),
              hub.release?.version ?? "",
            )}
          </p>
          <pre class="command">{[...new Set(behind().map((entry) => entry.command))].join("\n")}</pre>
        </Show>
        <Show when={invite()}>
          {(made) => (
            <div class="invite">
              <QrCode rows={made().qr} label={t.settings.qr} />
              <div class="invite-text">
                <code class="invite-code">{made().code}</code>
                <p class="muted">{t.settings.addDeviceHint(Math.round(made().seconds / 60))}</p>
              </div>
            </div>
          )}
        </Show>
        <Show when={inviteProblem()}>{(text) => <p class="problem">{text()}</p>}</Show>
      </section>
    </Dialog>
  );
}
