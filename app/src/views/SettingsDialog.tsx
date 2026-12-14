// The global provider, notifications, the machines, and this device's
// pairing.

import { createSignal, For, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { delayText, reasonOf } from "../lib/format";
import { openExternal } from "../lib/markdown";
import { allowed } from "../lib/notify";
import { bareRelay } from "../lib/tunnel";
import { install, updates } from "../lib/update";
import type { Machine } from "../proto";
import { hub, listModels, newPairing, routeMachine, setProvider, setPush, testPush, unpair } from "../state/hub";
import { content } from "../state/sessions";
import { confirm } from "../state/ui";
import { appUpdate, behind, ownVersion } from "../state/update";
import { t } from "../strings";
import { JoinCommand } from "./JoinCommand";
import { Select } from "./pick";
import { Button, CliChip, Dialog, Field, QrCode } from "./ui";

export function SettingsDialog(props: { onClose: () => void }): JSX.Element {
  return (
    <Dialog title={t.settings.title} onClose={props.onClose}>
      <ProviderSection />
      <NoticesSection />
      <MachinesSection />
      <HubSection />
    </Dialog>
  );
}

/** What a save or a check had to say, and the way to say it. */
function createOutcome() {
  const [outcome, setOutcome] = createSignal({ text: "", failed: false });
  const report = (text: string, failed = false) => setOutcome({ text, failed });
  return [outcome, report] as const;
}

/** The outcome as a line under the fields it is about. */
function Outcome(props: { outcome: { text: string; failed: boolean } }): JSX.Element {
  return (
    <Show when={props.outcome.text}>
      <p class={props.outcome.failed ? "problem" : "muted"}>{props.outcome.text}</p>
    </Show>
  );
}

/** Where the models come from: the provider's address and key. */
function ProviderSection(): JSX.Element {
  const [baseUrl, setBaseUrl] = createSignal(untrack(() => hub.provider.base_url));
  const [apiKey, setApiKey] = createSignal("");
  const [outcome, report] = createOutcome();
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
  return (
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
      <Outcome outcome={outcome()} />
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
  );
}

/** Notices: whether this device may show them, and where the hub posts one
 *  when the user is at no device. */
function NoticesSection(): JSX.Element {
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
  const [outcome, report] = createOutcome();
  const savePush = (event: SubmitEvent) => {
    event.preventDefault();
    const url = pushUrl().trim();
    if (url && !/^https?:\/\//.test(url)) return report(t.settings.pushBadAddress, true);
    setPush(url);
    report(t.settings.saved);
  };
  const tryPush = () => {
    report("");
    testPush()
      .then(() => report(t.settings.pushSent))
      .catch((error: Error) => report(t.settings.pushFailed(error.message), true));
  };
  return (
    <form class="form section" onSubmit={savePush}>
      <h3>{t.settings.notices}</h3>
      <p class="muted">{t.settings.noticesHint}</p>
      <div class="form-foot">
        <span>{t.settings.thisDevice}</span>
        <Show when={notices() !== null}>
          <span class={{ chip: true, "chip-on": !!notices(), "chip-off": !notices() }}>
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
      <Outcome outcome={outcome()} />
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
  );
}

/** The machines the hub knows, and the command that adds one. */
/** The machine a machine's model requests leave through, to be picked
 *  where there is another machine to pick. The way out is one machine long:
 *  a machine others leave through leaves from itself, and says for whom. */
function MachineRoute(props: { machine: Machine }): JSX.Element {
  const others = () => hub.machines.filter((other) => other.id !== props.machine.id);
  const comers = () => others().filter((other) => other.via === props.machine.id);
  const options = () => [
    { value: "", label: t.settings.viaSelf },
    ...others()
      .filter((other) => !other.via || other.id === props.machine.via)
      .map((other) => ({ value: other.id, label: other.name })),
  ];
  return (
    <Show when={others().length > 0}>
      <span class="machine-route">
        <Show
          when={comers().length === 0}
          fallback={
            <span class="muted">
              {t.settings.exitFor(
                comers()
                  .map((other) => other.name)
                  .join("、"),
              )}
            </span>
          }
        >
          <Select
            small
            lead={t.settings.via}
            label={t.settings.via}
            value={props.machine.via ?? ""}
            options={options()}
            onChange={(via) => routeMachine(props.machine.id, via || null)}
          />
        </Show>
      </span>
    </Show>
  );
}

function MachinesSection(): JSX.Element {
  // The command for one more machine, in view while there is none.
  const [joining, setJoining] = createSignal(untrack(() => hub.machines.length === 0));
  return (
    <section class="form section">
      <h3>{t.settings.machines}</h3>
      <ul class="machines">
        <For each={hub.machines} fallback={<li class="muted">{t.settings.noMachines}</li>}>
          {(machine) => (
            <li>
              <strong>{machine.name}</strong>
              <span class={{ chip: true, "chip-on": machine.online, "chip-off": !machine.online }}>
                {machine.online ? t.settings.online : t.settings.offline}
                {/* Known for the machines this device talks to. */}
                <Show when={machine.online && content.delays[machine.id] !== undefined}>
                  {" · "}
                  {delayText(content.delays[machine.id])}
                </Show>
              </span>
              <span class="muted">
                {machine.os} · weftd {machine.version}
              </span>
              <span class="grow" />
              <For each={machine.clis}>{(cli) => <CliChip cli={cli} />}</For>
              <MachineRoute machine={machine} />
            </li>
          )}
        </For>
      </ul>
      <Show when={hub.machines.length > 1}>
        <p class="muted">{t.settings.viaHint}</p>
      </Show>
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
  );
}

/** This device's hub: the relay, one more device, the versions and what is
 *  newer than them. */
function HubSection(): JSX.Element {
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
      setInviteProblem(t.settings.addDeviceFailed(reasonOf(error)));
    }
  };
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
      setUpdateProblem(t.update.failed(reasonOf(error)));
    }
    setFetched(null);
  };
  return (
    <section class="form section">
      <h3>{t.settings.hub}</h3>
      <div class="form-foot">
        <code>{bareRelay(hub.pairing?.relay ?? "")}</code>
        <Show when={hub.delay !== null}>
          <span class="chip chip-on" title={t.link.hubDelay}>
            {delayText(hub.delay!)}
          </span>
        </Show>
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
              <span class="chip chip-on">{t.update.available(release().version)}</span>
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
  );
}
