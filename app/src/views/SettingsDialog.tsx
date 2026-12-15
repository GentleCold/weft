// Machine settings, notifications, the machines, and this device's
// pairing.

import { createEffect, createSignal, For, onCleanup, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { control } from "../lib/cloud";
import { delayText, reasonOf } from "../lib/format";
import { allowed } from "../lib/notify";
import { bareRelay } from "../lib/tunnel";
import { newer } from "../lib/update";
import type { Cli, DeviceInfo, Machine, Reply } from "../proto";
import {
  approvals, hub, newPairing, renameMachine, routeMachine,
  targetOfMachine, unpair,
} from "../state/hub";
import { previousPairing, previousRelay } from "../state/pairing";
import { outbox } from "../state/outbox";
import { ask, content, draftsSynced } from "../state/sessions";
import { newTerminal } from "../state/terminals";
import { confirm } from "../state/ui";
import { behind, ownVersion } from "../state/update";
import { t } from "../strings";
import { pendingTransfers } from "../state/migration";
import { Backups, PendingTransfers } from "./Backups";
import { AppUpdate } from "./AppUpdate";
import { HarnessSettings } from "./HarnessSettings";
import { JoinCommand } from "./JoinCommand";
import { ProviderSection } from "./Providers";
import { Select } from "./pick";
import { Button, CliChip, Dialog, IconButton, QrCode, Segmented } from "./ui";

export function SettingsDialog(props: { onClose: () => void }): JSX.Element {
  type Tab = keyof typeof t.settings.tabs;
  const [tab, setTab] = createSignal<Tab>(untrack(() => behind().length ? "hub" : "machines"));
  const [openedHub, setOpenedHub] = createSignal(false);
  createEffect(tab, (name) => { if (name === "hub") setOpenedHub(true); });
  return (
    <Dialog title={t.settings.title} onClose={props.onClose}>
      <Segmented value={tab()} onChange={setTab} options={
        (Object.keys(t.settings.tabs) as Tab[]).map((value) => ({ value, label: t.settings.tabs[value] }))
      } />
      <Show when={tab() === "machines"}><MachinesSection close={props.onClose} /></Show>
      <div hidden={tab() !== "notices"}><NoticesSection /></div>
      <Show when={openedHub()}><div hidden={tab() !== "hub"}><HubSection active={tab() === "hub"} /></div></Show>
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
  return (
    <section class="form section">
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
    </section>
  );
}

/** The machines the hub knows, and the command that adds one. */
/** The machine a machine's model requests leave through, to be picked
 *  where there is another machine to pick. The way out is one machine long:
 *  a machine others leave through leaves from itself, and says for whom. */
function MachineRoute(props: { machine: Machine }): JSX.Element {
  const others = () => hub.machines.filter((other) => other.id !== props.machine.id && !other.endpoint?.isolated);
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

type HarnessInfo = Extract<Reply, { kind: "harness" }>;
type HarnessRow = { info?: HarnessInfo; busy?: boolean; problem?: string; pending?: boolean };

function Harnesses(props: { machine: Machine; close: () => void }): JSX.Element {
  const [rows, setRows] = createSignal<Partial<Record<Cli, HarnessRow>>>({});
  const row = (cli: Cli) => rows()[cli];
  const automatic = (cli: Cli) => row(cli)?.pending ?? row(cli)?.info?.automatic ?? false;
  const clis = () => props.machine.clis;
  const active = () => clis().filter(automatic).length;
  const busy = () => clis().some((cli) => row(cli)?.busy);
  const known = () => clis().every((cli) => row(cli)?.info);
  const manage = async (cli: Cli, check = false, install = false, enabled: boolean | null = null) => {
    const target = targetOfMachine(props.machine.id);
    if (!target || !props.machine.online || row(cli)?.busy) return;
    const info = row(cli)?.info;
    const update = (next: HarnessRow) => setRows((all) => ({ ...all, [cli]: next }));
    update({ info, busy: true, pending: enabled ?? undefined });
    try {
      const answer = await ask(target, { kind: "harness", cli, check, install, automatic: enabled }, "harness");
      update({ info: { ...answer, latest: answer.latest ?? info?.latest ?? null } });
    } catch (error) {
      update({ info, problem: reasonOf(error) });
    }
  };
  const all = (enabled?: boolean) => {
    for (const cli of clis()) {
      if (enabled === undefined || automatic(cli) !== enabled) void manage(cli, enabled === undefined, false, enabled);
    }
  };
  createEffect(() => props.machine.online && clis().join(","), (online) => {
    if (online) untrack(() => { for (const cli of clis()) void manage(cli); });
  });
  const login = (cli: Cli) => {
    newTerminal(props.machine.id, "~", cli);
    props.close();
  };
  return <>
    <Show when={clis().length > 1}>
      <div class="harness-actions harness-all">
        <label>
          <input type="checkbox" checked={known() && active() === clis().length}
            prop:indeterminate={active() > 0 && active() < clis().length}
            disabled={!props.machine.online || busy() || !known()}
            onChange={(event) => all(event.currentTarget.checked)} />
          {t.settings.automaticAll}
          <Show when={known()}><small>{t.settings.partial(active(), clis().length)}</small></Show>
        </label>
        <Button onClick={() => all()} disabled={!props.machine.online || busy()}>{t.settings.checkAll}</Button>
      </div>
    </Show>
    <For each={clis()}>{(cli) => {
      const [preview, setPreview] = createSignal(false);
      const info = () => row(cli)?.info;
      const disabled = () => !props.machine.online || row(cli)?.busy;
      return <div class="harness">
        <CliChip cli={cli} /><code>{info()?.installed}</code><span class="grow" />
        <Button onClick={() => setPreview(!preview())} disabled={!props.machine.online}>
          {preview() ? t.harnessConfig.close : t.harnessConfig.open}
        </Button>
        <Button onClick={() => login(cli)} disabled={!props.machine.online}>{t.settings.login}</Button>
        <Button onClick={() => manage(cli, true)} disabled={disabled()}>
          {row(cli)?.busy ? t.settings.waiting : row(cli)?.problem ? t.settings.retry : t.settings.check}
        </Button>
        <Show when={info()}>{(seen) => (
          <div class="harness-actions">
            <label><input type="checkbox" checked={automatic(cli)} disabled={disabled()}
              onChange={(event) => manage(cli, false, false, event.currentTarget.checked)} />{t.settings.automatic}</label>
            <Show when={seen().latest}>{(latest) => (
              <Show when={newer(latest(), seen().installed)} fallback={<span>{t.settings.current}</span>}>
                <Button onClick={() => manage(cli, true, true)} disabled={disabled()}>
                  {t.settings.upgrade(latest())}
                </Button>
              </Show>
            )}</Show>
          </div>
        )}</Show>
        <Show when={preview()}>
          <HarnessSettings machine={props.machine.id} cli={cli} />
        </Show>
        <Show when={row(cli)?.problem}>{(text) => <span class="problem">{text()}</span>}</Show>
      </div>;
    }}</For>
  </>;
}

function MachinesSection(props: { close: () => void }): JSX.Element {
  const [selected, choose] = createSignal(untrack(() => hub.machines.find((one) => one.online)?.id ?? ""));
  const current = () => hub.machines.find((one) => one.id === selected()) ?? hub.machines[0];
  const [providers, setProviders] = createSignal(false);
  const [joining, setJoining] = createSignal(untrack(() => hub.machines.length === 0));
  return (
    <section class="form section">
      <Show when={current()} fallback={<p class="muted">{t.settings.noMachines}</p>}>
        <Select value={current()?.id ?? ""} label={t.harnessConfig.machine}
          options={hub.machines.map((one) => ({ value: one.id, label: one.name, note: one.online ? "" : t.side.offline }))}
          onChange={(id) => { choose(id); setProviders(false); }} />
      </Show>
      <ul class="machines">
        <For each={current() ? [current()] : []} keyed={(machine) => machine.id}>
          {(read) => {
            const machine = () => read();
            return <li>
              <MachineName machine={machine()} />
              <span class={{ chip: true, "chip-on": machine().online, "chip-off": !machine().online }}>
                {machine().online ? t.settings.online : t.settings.offline}
                {/* Known for the machines this device talks to. */}
                <Show when={machine().online && content.delays[machine().id] !== undefined}>
                  {" · "}
                  {delayText(content.delays[machine().id])}
                </Show>
              </span>
              <span class="muted">
                {machine().os} · weftd {machine().version}
              </span>
              <span class="grow" />
              <Show when={!machine().endpoint?.isolated}><MachineRoute machine={machine()} /></Show>
              <Harnesses machine={machine()} close={props.close} />
              <Button onClick={() => setProviders(!providers())}>{t.settings.provider}</Button>
              <Show when={providers()}><ProviderSection machine={machine().id} /></Show>
            </li>;
          }}
        </For>
      </ul>
      <Show when={hub.machines.length > 1}>
        <p class="muted">{t.settings.viaHint}</p>
      </Show>
      <Show when={hub.pairing?.privateKey}>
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
      </Show>
    </section>
  );
}

/** This device's hub: the relay, one more device, the versions and what is
 *  newer than them. */
function Devices(props: { active: boolean }): JSX.Element {
  const [devices, setDevices] = createSignal<DeviceInfo[]>([]);
  const [sent, setSent] = createSignal(false);
  let expiry: number | undefined;
  onCleanup(() => window.clearTimeout(expiry));
  createEffect(() => approvals()?.transfer_until, (until) => {
    window.clearTimeout(expiry);
    const remaining = (until ?? 0) * 1000 - Date.now();
    setSent(remaining > 0);
    if (remaining > 0) expiry = window.setTimeout(() => setSent(false), remaining);
  });
  const trusted = () => approvals()?.trusted === true;
  const [busy, setBusy] = createSignal(false);
  const [problem, setProblem] = createSignal("");
  let refreshPending = false;
  const update = async (action: { type: "devices" } | { type: "revoke" | "transfer_trust"; id: string } |
    { type: "isolate"; id: string; isolated: boolean }) => {
    const pairing = hub.pairing;
    if (!pairing?.privateKey) return;
    if (busy()) {
      if (action.type === "devices") refreshPending = true;
      return;
    }
    if (action.type === "revoke" && !await confirm(t.settings.revokeHint, t.settings.revoke)) return;
    if (action.type === "transfer_trust") {
      const name = devices().find((d) => d.id === action.id)?.name;
      if (!name || !await confirm(t.pair.transferHint(name), t.pair.transfer)) return;
    }
    setBusy(true);
    setProblem("");
    try {
      const result = await control(pairing.relay, pairing.privateKey, { ...action, token: pairing.token });
      if (result.type !== "devices") throw new Error();
      setDevices(result.devices);
    } catch {
      setProblem(t.settings.devicesError);
    } finally {
      setBusy(false);
    }
  };
  createEffect(busy, (inFlight) => {
    if (!inFlight && refreshPending) {
      refreshPending = false;
      void update({ type: "devices" });
    }
  });
  createEffect(() => props.active ? approvals()?.revision : undefined, (revision) => {
    if (revision !== undefined) void update({ type: "devices" });
  });
  return <>
    <div class="form-foot">
      <h3>{t.settings.devices}</h3><span class="grow" />
      <IconButton icon="refresh" label={t.settings.refreshDevices} onClick={() => update({ type: "devices" })} />
    </div>
    <For each={devices()} keyed={(item) => item.id}>{(device) => {
      const machine = () => hub.machines.find((one) => one.id === device().id);
      const isolated = () => !!machine()?.endpoint?.isolated;
      return <div class="form-foot">
        <strong>{machine()?.name || device().name}</strong>
        <Show when={device().trusted}><small class="chip chip-on">{t.pair.trusted}</small></Show>
        <small class="muted">{new Date(device().added * 1000).toLocaleString()}</small>
        <span class="grow" />
        <Show when={machine()?.endpoint?.dedicated}><small>{t.join.dedicated}</small></Show>
        <Show when={trusted() && machine() && !machine()?.endpoint?.dedicated}>
          <Button disabled={busy()} onClick={() => update({ type: "isolate", id: device().id, isolated: !isolated() })}>
            {isolated() ? t.settings.isolated : t.settings.isolate}
          </Button>
        </Show>
        <Show when={!device().current} fallback={<small>{t.settings.thisDevice}</small>}>
          <Show when={trusted()}>
            <Show when={device().role === "client"}>
              <Button disabled={busy()} onClick={() => update({ type: "transfer_trust", id: device().id })}>
                {t.pair.transfer}
              </Button>
            </Show>
            <Button kind="danger" disabled={busy()} onClick={() => update({ type: "revoke", id: device().id })}>
              {t.settings.revoke}
            </Button>
          </Show>
        </Show>
      </div>;
    }}</For>
    <Show when={sent() && trusted()}><p role="status">{t.pair.transferSent}</p></Show>
    <p class="muted">{t.pair.ownerOnly}</p>
    <p class="muted">{t.settings.isolateHint}</p>
    <Show when={problem()}><p class="problem">{problem()}</p></Show>
  </>;
}

function HubSection(props: { active: boolean }): JSX.Element {
  const [problem, setProblem] = createSignal("");
  const [updating, setUpdating] = createSignal(false);
  const [outcome, report] = createOutcome();
  const upgrade = async () => {
    const version = hub.release?.version;
    if (!version || !await confirm(t.update.confirm, t.update.servers)) return;
    setUpdating(true);
    const failures: string[] = [];
    const pending = behind();
    for (const { name, machineId } of pending) {
      report(t.update.progress(name));
      try {
          const target = targetOfMachine(machineId);
          if (!target || !hub.machines.some((machine) => machine.id === machineId && machine.online)) {
            throw new Error(t.settings.offline);
          }
          await ask(target, { kind: "update_server", version }, "updating");
      } catch (error) {
        failures.push(`${name}: ${reasonOf(error)}`);
      }
    }
    report(failures.join(" · ") || t.update.restarting, !!failures.length);
    setUpdating(false);
  };
  const leave = async (resume = false) => {
    if (!resume && approvals()?.trusted) return setProblem(t.settings.transferFirst);
    if (!draftsSynced()) return setProblem(t.settings.waitDraft);
    if (outbox.list.length) return setProblem(t.settings.pendingMessages);
    try {
      if ((await pendingTransfers()).length) return setProblem(t.project.finishFirst);
    } catch {
      return setProblem(t.settings.clearFailed);
    }
    if (resume) return previousPairing();
    if (!await confirm(t.settings.unpairConfirm, t.settings.unpair)) return;
    const pairing = hub.pairing;
    if (pairing?.privateKey) {
      const response = await control(pairing.relay, pairing.privateKey, { type: "leave", token: pairing.token }).catch(() => undefined);
      if (response?.type === "rejected" && response.reason === "transfer trust") return setProblem(t.settings.transferFirst);
      if (response?.type !== "devices") return setProblem(t.settings.devicesError);
    }
    try {
      await unpair();
    } catch {
      setProblem(t.settings.clearFailed);
    }
  };
  // The code that lets one more device in, shown until it runs out.
  const [invite, setInvite] = createSignal<{ code: string; qr: string[]; seconds: number } | null>(null);
  const [inviteProblem, setInviteProblem] = createSignal("");
  let expiry: number | undefined;
  let generation = 0;
  onCleanup(() => { generation++; window.clearTimeout(expiry); });
  createEffect(() => approvals()?.generation, () => {
    generation++;
    window.clearTimeout(expiry);
    setInvite(null);
  });
  const addDevice = async () => {
    const mine = ++generation;
    setInviteProblem("");
    try {
      const made = await newPairing();
      if (mine !== generation) return;
      window.clearTimeout(expiry);
      setInvite(made);
      expiry = window.setTimeout(() => setInvite(null), made.seconds * 1000);
    } catch (error) {
      if (mine === generation) setInviteProblem(t.settings.addDeviceFailed(reasonOf(error)));
    }
  };
  return (
    <section class="form section">
      <div class="form-foot">
        <h3>{t.settings.hub}</h3>
        <span class="grow" />
        <Show when={hub.pairing?.privateKey}><Button onClick={addDevice}>{t.settings.addDevice}</Button></Show>
      </div>
      <Show when={problem()}><p role="alert" class="problem">{problem()}</p></Show>
      <div class="form-foot">
        <span class="muted">{t.pair.worker}</span>
        <code>{bareRelay(hub.pairing?.relay ?? "")}</code>
        <Show when={hub.delay !== null}>
          <span class="chip chip-on" title={t.link.hubDelay}>
            {delayText(hub.delay!)}
          </span>
        </Show>
        <span class="grow" />
        <Button kind="danger" onClick={() => leave()}>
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
      <Show when={previousRelay}>
        <Button onClick={() => leave(true)}>{t.pair.previous(bareRelay(previousRelay!))}</Button>
      </Show>
      <Show when={hub.pairing?.privateKey}><Devices active={props.active} /></Show>
      <PendingTransfers />
      <Backups />
      <Show when={inviteProblem()}>{(text) => <p class="problem">{text()}</p>}</Show>
    </section>
  );
}
