// The global provider, notifications, the machines, and this device's
// pairing.

import { createSignal, For, onSettled, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { delayText, reasonOf } from "../lib/format";
import { allowed } from "../lib/notify";
import { bareRelay } from "../lib/tunnel";
import { newer } from "../lib/update";
import type { Cli, Machine, Reply } from "../proto";
import {
  backupHub, hub, listModels, newPairing, renameMachine, routeMachine, setProvider, setPush,
  targetOfMachine, testPush, unpair, updateHub,
} from "../state/hub";
import { outbox } from "../state/outbox";
import { hubs } from "../state/pairing";
import { ask, content, draftsSynced } from "../state/sessions";
import { newTerminal } from "../state/terminals";
import { confirm } from "../state/ui";
import { behind, ownVersion } from "../state/update";
import { t } from "../strings";
import { AppUpdate } from "./AppUpdate";
import { JoinCommand } from "./JoinCommand";
import { Pair, SavedHubs } from "./Pair";
import { Select } from "./pick";
import { Button, CliChip, Dialog, Field, IconButton, QrCode, Segmented } from "./ui";

export function SettingsDialog(props: { onClose: () => void }): JSX.Element {
  type Tab = keyof typeof t.settings.tabs;
  const [tab, setTab] = createSignal<Tab>(untrack(() => behind().length ? "hub" : "machines"));
  return (
    <Dialog title={t.settings.title} onClose={props.onClose}>
      <Segmented value={tab()} onChange={setTab} options={
        (Object.keys(t.settings.tabs) as Tab[]).map((value) => ({ value, label: t.settings.tabs[value] }))
      } />
      <div hidden={tab() !== "machines"}><MachinesSection close={props.onClose} /></div>
      <div hidden={tab() !== "provider"}><ProviderSection /></div>
      <div hidden={tab() !== "notices"}><NoticesSection /></div>
      <div hidden={tab() !== "hub"}><HubSection /></div>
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

function MachineName(props: { machine: Machine }): JSX.Element {
  const [editing, setEditing] = createSignal(false);
  let field!: HTMLInputElement;
  const edit = () => {
    setEditing(true);
    requestAnimationFrame(() => field?.select());
  };
  return (
    <Show when={editing()} fallback={
      <>
        <strong class="machine-name" title={props.machine.name}>{props.machine.name}</strong>
        <IconButton icon="edit" label={t.settings.renameMachine} onClick={edit} />
      </>
    }>
      <form class="machine-edit" onSubmit={(event) => {
        event.preventDefault();
        const name = field.value.trim();
        if (!name || hub.status !== "online") return;
        if (name !== props.machine.name) renameMachine(props.machine.id, name);
        setEditing(false);
      }}>
        <input ref={field} value={props.machine.name} maxlength={80} required aria-label={t.settings.renameMachine}
          onKeyDown={(event) => {
            if (event.key === "Escape" && !event.isComposing) {
              event.stopPropagation();
              setEditing(false);
            }
          }}
        />
        <Button type="submit" disabled={hub.status !== "online"}>{t.settings.saveMachine}</Button>
        <IconButton icon="close" label={t.common.cancel} onClick={() => setEditing(false)} />
      </form>
    </Show>
  );
}

function Harness(props: { machine: Machine; cli: Cli; close: () => void }): JSX.Element {
  const [info, setInfo] = createSignal<Extract<Reply, { kind: "harness" }>>();
  const [busy, setBusy] = createSignal(false);
  const [problem, setProblem] = createSignal("");
  const manage = async (check: boolean, install = false, automatic: boolean | null = null) => {
    const target = targetOfMachine(props.machine.id);
    if (!target || !props.machine.online) return;
    setBusy(true);
    setProblem("");
    try {
      const answer = await ask(target, { kind: "harness", cli: props.cli, check, install, automatic }, "harness");
      setInfo((previous) => ({ ...answer, latest: answer.latest ?? previous?.latest ?? null }));
    } catch (error) {
      setProblem(reasonOf(error));
    } finally {
      setBusy(false);
    }
  };
  onSettled(() => { void untrack(() => manage(false)); });
  const login = () => {
    newTerminal(props.machine.id, "~", props.cli);
    props.close();
  };
  return (
    <div class="harness">
      <CliChip cli={props.cli} /><code>{info()?.installed}</code><span class="grow" />
      <Button onClick={login} disabled={!props.machine.online}>{t.settings.login}</Button>
      <Button onClick={() => manage(true)} disabled={!props.machine.online || busy()}>
        {busy() ? t.settings.waiting : t.settings.check}
      </Button>
      <Show when={info()}>{(seen) => (
        <div class="harness-actions">
          <label><input type="checkbox" checked={seen().automatic} disabled={busy() || !props.machine.online}
            onChange={(event) => manage(false, false, event.currentTarget.checked)} />{t.settings.automatic}</label>
          <Show when={seen().latest}>{(latest) => (
            <Show when={newer(latest(), seen().installed)} fallback={<span>{t.settings.current}</span>}>
              <Button onClick={() => manage(true, true)} disabled={busy() || !props.machine.online}>
                {t.settings.upgrade(latest())}
              </Button>
            </Show>
          )}</Show>
        </div>
      )}</Show>
      <Show when={problem()}><span class="problem">{problem()}</span></Show>
    </div>
  );
}

function MachinesSection(props: { close: () => void }): JSX.Element {
  // The command for one more machine, in view while there is none.
  const [joining, setJoining] = createSignal(untrack(() => hub.machines.length === 0));
  return (
    <section class="form section">
      <h3>{t.settings.machines}</h3>
      <ul class="machines">
        <For each={hub.machines} fallback={<li class="muted">{t.settings.noMachines}</li>}>
          {(machine) => (
            <li>
              <MachineName machine={machine} />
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
              <MachineRoute machine={machine} />
              <For each={machine.clis}>{(cli) => <Harness machine={machine} cli={cli} close={props.close} />}</For>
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
  const [adding, setAdding] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  const [archive, setArchive] = createSignal("");
  const [problem, setProblem] = createSignal("");
  const backup = async () => {
    setSaving(true);
    setProblem("");
    setArchive("");
    try {
      setArchive(await backupHub());
    } catch (error) {
      setProblem(t.settings.backupFailed(reasonOf(error)));
    } finally {
      setSaving(false);
    }
  };
  const [updating, setUpdating] = createSignal(false);
  const [outcome, report] = createOutcome();
  const upgrade = async (onlyHub = false) => {
    const version = hub.release?.version;
    const allowed = onlyHub ? () => confirm(t.update.hubWarning, t.update.hubOnly)
      : () => confirm(t.update.confirm, t.update.servers);
    if (!version || !(await allowed())) return;
    setUpdating(true);
    const failures: string[] = [];
    const pending = behind().filter((entry) => !onlyHub || !entry.machineId).reverse();
    for (const { name, machineId } of pending) {
      report(t.update.progress(name));
      try {
        if (machineId) {
          const target = targetOfMachine(machineId);
          if (!target || !hub.machines.some((machine) => machine.id === machineId && machine.online)) {
            throw new Error(t.settings.offline);
          }
          await ask(target, { kind: "update_server", version }, "updating");
        } else if (!failures.length) await updateHub(version);
      } catch (error) {
        failures.push(`${name}: ${reasonOf(error)}`);
      }
    }
    if (failures.length && !onlyHub && pending.some((entry) => !entry.machineId)) failures.push(t.update.resume);
    report(failures.join(" · ") || t.update.restarting, !!failures.length);
    setUpdating(false);
  };
  const leave = async () => {
    if (!draftsSynced()) return setProblem(t.settings.waitDraft);
    if (outbox.list.length) return setProblem(t.settings.pendingMessages);
    if (!await confirm(t.settings.unpairConfirm, t.settings.unpair)) return;
    try {
      await unpair();
    } catch {
      setProblem(t.settings.clearFailed);
    }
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
  return (
    <section class="form section">
      <h3>{hubs[0]?.name ?? t.settings.hub}</h3>
      <SavedHubs />
      <div class="form-foot">
        <Button onClick={() => setAdding(!adding())}>{adding() ? t.common.cancel : t.settings.addHub}</Button>
        <Button onClick={addDevice}>{t.settings.addDevice}</Button>
      </div>
      <Show when={adding()}><Pair embedded /></Show>
      <Show when={problem()}><p role="alert" class="problem">{problem()}</p></Show>
      <div class="form-foot">
        <code>{bareRelay(hub.pairing?.relay ?? "")}</code>
        <Show when={hub.delay !== null}>
          <span class="chip chip-on" title={t.link.hubDelay}>
            {delayText(hub.delay!)}
          </span>
        </Show>
        <span class="grow" />
        <Button kind="danger" onClick={leave}>
          {t.settings.unpair}
        </Button>
      </div>
      <Show when={t.settings.versions(hub.version, ownVersion())}>
        {(text) => <p class="muted">{text()}</p>}
      </Show>
      <AppUpdate />
      <Show when={behind().length > 0}>
        <p class="muted">
          {t.update.behind(
            behind().map((entry) => `${entry.name} ${entry.version}`),
            hub.release?.version ?? "",
          )}
        </p>
        <Button disabled={updating()} onClick={() => upgrade()}>{t.update.servers}</Button>
        <Show when={behind().some((entry) => !entry.machineId) && behind().length > 1}>
          <Button disabled={updating()} onClick={() => upgrade(true)}>{t.update.hubOnly}</Button>
        </Show>
        <pre class="command">{[...new Set(behind().map((entry) => entry.command))].join("\n")}</pre>
      </Show>
      <Outcome outcome={outcome()} />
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
      <h3>{t.settings.backupTitle}</h3>
      <p class="muted">{t.settings.backupHint}</p>
      <Button disabled={saving() || hub.status !== "online"} onClick={backup}>
        {saving() ? t.settings.backingUp : t.settings.backup}
      </Button>
      <Show when={archive()}>
        <p role="status">{t.settings.backupSaved}</p>
        <pre class="command">{archive()}</pre>
        <p class="muted">{t.settings.migrate}</p>
        <pre class="command">{"weft-hub verify <backup>\nweft-hub --data-dir <new-dir> restore <backup>"}</pre>
      </Show>
      <Show when={inviteProblem()}>{(text) => <p class="problem">{text()}</p>}</Show>
    </section>
  );
}
