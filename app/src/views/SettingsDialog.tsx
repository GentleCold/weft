// Keep in-progress settings and backups mounted while switching sections.
import { createEffect, createSignal, For, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { cacheUsage, clearDownloads } from "../lib/cache";
import { phone } from "../lib/device";
import { compactBytes, delayText, reasonOf } from "../lib/format";
import { allowed, noticePreviews, showNoticePreviews, testNotification } from "../lib/notify";
import type { Machine } from "../proto";
import { approvals, hub, renameMachine, routeMachine, targetOf, targetOfMachine } from "../state/hub";
import { ask, content } from "../state/sessions";
import { detail } from "../state/back";
import { configDrafts, configKeys, confirm, selected } from "../state/ui";
import { appUpdate, behind } from "../state/update";
import { t } from "../strings";
import { Backups, PendingTransfers } from "./Backups";
import { AppUpdate, VersionInfo } from "./AppUpdate";
import { DeviceSettings } from "./DeviceSettings";
import { HarnessSettings } from "./HarnessSettings";
import { JoinCommand } from "./JoinCommand";
import { MachineProfiles } from "./MachineProfiles";
import { Select } from "./pick";
import { Button, CopyMessage, Dialog, Icon, IconButton, type IconName } from "./ui";

export function SettingsDialog(props: { machineId?: string; onClose: () => void }): JSX.Element {
  type Tab = keyof typeof t.settings.tabs;
  const icons: Record<Tab, IconName> = { machines: "machine", devices: "network", backup: "archive", general: "sliders" };
  const initial = untrack(() => !props.machineId && (appUpdate() || behind().length) ? "general" : "machines");
  const [tab, setTab] = createSignal<Tab>(initial);
  const [visited, setVisited] = createSignal(new Set<Tab>([initial]));
  const opened = (name: Tab) => visited().has(name);
  const selectTab = (name: Tab) => {
    setTab(name);
    setVisited((old) => old.has(name) ? old : new Set(old).add(name));
  };
  return (
    <Dialog title={t.settings.title} back={detail()} onClose={props.onClose}>
      <nav class="settings-nav" aria-label={t.settings.title}>
        <For each={Object.keys(t.settings.tabs) as Tab[]}>{(name) =>
          <button aria-current={tab() === name ? "page" : undefined} onClick={() => selectTab(name)}>
            <Icon name={icons[name]} />{t.settings.tabs[name]}
          </button>
        }</For>
      </nav>
      <Show when={opened("machines")}>
        <div class="settings-page" hidden={tab() !== "machines"}>
          <MachinesSection machineId={props.machineId} active={tab() === "machines"} close={props.onClose} />
        </div>
      </Show>
      <Show when={opened("devices")}>
        <div class="settings-page" hidden={tab() !== "devices"}><DeviceSettings active={tab() === "devices"} /></div>
      </Show>
      <Show when={opened("backup")}>
        <div class="settings-page" hidden={tab() !== "backup"}><PendingTransfers /><Backups /></div>
      </Show>
      <Show when={opened("general")}>
        <div class="settings-page general" hidden={tab() !== "general"}>
          <Updates />
          <Downloads active={tab() === "general"} />
          <NoticesSection />
          <Shortcuts />
        </div>
      </Show>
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

function Downloads(props: { active: boolean }) {
  const [usage, setUsage] = createSignal<Awaited<ReturnType<typeof cacheUsage>>>();
  const [busy, setBusy] = createSignal(false);
  const [problem, setProblem] = createSignal("");
  const size = () => (usage()?.history ?? 0) + (usage()?.assets ?? 0);
  let request = 0;
  async function refresh(clear = false) {
    const token = ++request;
    setBusy(true);
    setProblem("");
    try {
      if (clear) await clearDownloads();
      const current = await cacheUsage();
      if (token === request) setUsage(current);
    } catch (error) {
      if (token === request) setProblem(reasonOf(error));
    } finally {
      if (token === request) setBusy(false);
    }
  }
  createEffect(() => props.active, (active) => { if (active) void refresh(); });
  async function clear() {
    if (await confirm(t.settings.clearHint, t.settings.clearDownloads)) await refresh(true);
  }
  return <section class="section settings-cache">
    <div class="settings-heading">
      <h3>{t.settings.downloads}<Show when={usage()}>
        <small>{t.settings.cacheSize(compactBytes(size()))}</small>
      </Show></h3>
      <Button kind="secondary" onClick={clear} disabled={busy() || !size()}>{t.settings.clearDownloads}</Button>
    </div>
    <Show when={usage()}>{(info) => <>
      <div class="cache-track" hidden={!size()} aria-hidden="true">
        <span style={{ width: (size() ? 100 * info().history / size() : 0) + "%" }} />
      </div>
      <dl class="cache-size">
        <div><dt>{t.settings.storedHistory}</dt><dd>{compactBytes(info().history)}</dd></div>
        <div><dt>{t.settings.storedFiles}</dt><dd>{compactBytes(info().assets)}</dd></div>
      </dl>
    </>}</Show>
    <p class="muted">{t.settings.clearHint}</p>
    <Show when={problem()}><p class="problem">{problem()}</p></Show>
  </section>;
}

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
    <section class="section">
      <div class="settings-heading">
        <h3>{t.settings.notices}
          <Show when={notices() !== null}>
            <small class={{ enabled: !!notices() }}>
              {notices() ? t.settings.noticesOn : t.settings.noticesOff}
            </small>
          </Show>
        </h3>
        <Show when={notices()}>
          <Button kind="secondary" onClick={() => void testNotification()}>{t.settings.noticeTest}</Button>
        </Show>
        <Show when={notices() === false}>
          <Button kind="secondary" onClick={allow}>{t.settings.noticesAllow}</Button>
        </Show>
      </div>
      <p class="muted">{t.settings.noticesHint}</p>
      <Show when={notices()}>
        <label class="notice-preview">
          <input type="checkbox" checked={noticePreviews()} onChange={(e) => showNoticePreviews(e.currentTarget.checked)} />
          <span>{t.settings.noticePreview}<small>{t.settings.lockScreen}</small></span>
        </label>
      </Show>
      <Show when={refused()}>
        <p class="problem">{t.settings.noticesRefused}</p>
      </Show>
    </section>
  );
}

/** The machine a machine's model requests leave through, to be picked
 *  where there is another machine to pick. The way out is one machine long:
 *  a machine others leave through leaves from itself, and says for whom. */
function MachineRoute(props: { machine: Machine }): JSX.Element {
  const others = () => hub.machines.filter((other) => other.id !== props.machine.id && other.endpoint && !other.endpoint.isolated);
  const comers = () => others().filter((other) => other.via === props.machine.id);
  const options = () => [
    { value: "", label: t.settings.viaSelf },
    ...others()
      .filter((other) => !other.via || other.id === props.machine.via)
      .map((other) => ({ value: other.id, label: other.name })),
  ];
  return (
    <Show when={others().length > 0}>
      <div class="machine-route">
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
            disabled={!approvals()?.trusted}
            lead={t.settings.via}
            label={t.settings.via}
            value={props.machine.via ?? ""}
            options={options()}
            onChange={(via) => routeMachine(props.machine.id, via || null)}
          />
        </Show>
        <span class="muted">{approvals()?.trusted ? t.settings.viaHint : t.settings.viaTrusted}</span>
      </div>
    </Show>
  );
}

function MachineName(props: { machine: Machine; choose: (id: string) => void }): JSX.Element {
  const [editing, setEditing] = createSignal(false);
  let field!: HTMLInputElement;
  const edit = () => {
    setEditing(true);
    requestAnimationFrame(() => field?.select());
  };
  return (
    <Show when={editing()} fallback={
      <>
        <Select small value={props.machine.id} label={t.harnessConfig.machine}
          options={hub.machines.map((one) => ({
            value: one.id, label: one.name, icon: "machine", note: one.online ? t.settings.online : t.settings.offline,
          }))}
          onChange={props.choose} />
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

function MachinesSection(props: { machineId?: string; active: boolean; close: () => void }): JSX.Element {
  const [id, choose] = createSignal(untrack(() =>
    props.machineId ?? targetOf(selected() ?? "")?.machineId ?? hub.machines.find((one) => one.online)?.id ?? ""));
  const current = () => hub.machines.find((one) => one.id === id()) ?? hub.machines[0];
  const [joining, setJoining] = createSignal(untrack(() => hub.machines.length === 0));
  const invite = () =>
    <Button onClick={() => setJoining(!joining())}>{joining() ? t.common.close : t.settings.addMachine}</Button>;
  const invitation = () => (
    <Show when={joining()}>
      <div class="machine-invite">
        <p class="muted">{t.settings.addMachineHint}</p>
        <JoinCommand />
      </div>
    </Show>
  );
  return (
    <section class="form section">
      <For each={configKeys().filter((id) => {
        const edit = configDrafts.get(id);
        return edit && !hub.machines.some((m) => m.id === edit.machine && m.clis.includes(edit.cli));
      })}>{(id) => {
        const edit = configDrafts.get(id)!;
        const [open, setOpen] = createSignal(false);
        return <>
          <Button onClick={() => setOpen(!open())}>{edit.name} · {t.cli[edit.cli]} · {t.harnessConfig.recovered}</Button>
          <Show when={open()}><HarnessSettings machine={edit.machine} cli={edit.cli} /></Show>
        </>;
      }}</For>
      <Show when={!current()}>
        <div class="settings-heading"><h3>{t.settings.machines}</h3>{invite()}</div>
        <p class="muted">{t.settings.noMachines}</p>
        {invitation()}
      </Show>
      <For each={current() ? [current()] : []} keyed={(machine) => machine.id}>
        {(machine) => {
          return <>
            <div class="machine-picker">
              <MachineName machine={machine()} choose={choose} />
              <span class="grow" />
              {invite()}
            </div>
            <div class="machine-details">
              <span class={{ "machine-status": true, online: machine().online }}>
                {machine().online ? t.settings.online : t.settings.offline}
                <Show when={machine().online && content.delays[machine().id] !== undefined}>
                  {" · "}{delayText(content.delays[machine().id])}
                </Show>
              </span>
              <span>{t.settings.osName(machine().os)} · weftd {machine().version}</span>
              <Show when={machine().endpoint?.isolated}><span class="network-lock">
                <Icon name="lock" />{t.settings.isolatedState}
              </span></Show>
            </div>
            {invitation()}
            <MachineProfiles machine={machine()} active={props.active} close={props.close}>
              <Show when={machine().endpoint && !machine().endpoint?.isolated}><MachineRoute machine={machine()} /></Show>
            </MachineProfiles>
          </>;
        }}
      </For>
    </section>
  );
}

function Shortcuts(): JSX.Element {
  return <Show when={!phone}>
    <section class="section">
      <h3>{t.settings.shortcuts}</h3>
      <dl class="shortcut-list">
        <For each={t.settings.keys}>{([key, description]) =>
          <div><dt><kbd>{key}</kbd></dt><dd>{description}</dd></div>
        }</For>
      </dl>
    </section>
  </Show>;
}

function Updates(): JSX.Element {
  const [updating, setUpdating] = createSignal(false);
  const [outcome, report] = createOutcome();
  const available = () => behind().filter((entry) => entry.online);
  const upgrade = async () => {
    const version = hub.release?.version;
    const pending = available();
    if (!version || !pending.length || !await confirm(t.update.confirm, t.update.servers)) return;
    setUpdating(true);
    const failures: string[] = [];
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
  return <>
    <section class="section">
      <VersionInfo hubVersion={hub.version} />
      <AppUpdate />
    </section>
    <Show when={behind().length || updating() || outcome().text}>
      <section class="section">
        <div class="settings-heading">
          <h3>{t.update.machines}</h3>
          <Show when={available().length}>
            <Button kind="secondary" disabled={updating()} onClick={upgrade}>{t.update.servers}</Button>
          </Show>
        </div>
        <For each={behind()} keyed={(entry) => entry.machineId}>{(entry) => (
          <div class="version-row">
            <Icon name="machine" />
            <bdi title={entry().name}>{entry().name}</bdi>
            <Show when={!entry().online}><small>{t.settings.offline}</small></Show>
            <code>{entry().version}</code>
            <Show when={entry().online}>
              <Icon name="forward" /><code class="new-version">{hub.release?.version}</code>
            </Show>
          </div>
        )}</For>
        <Outcome outcome={outcome()} />
        <Show when={behind().length}>
          <details class="manual-update">
            <summary><Icon name="chevron" />{t.update.manual}</summary>
            <div class="settings-heading">
              <code>weftd update</code><CopyMessage compact text={() => "weftd update"} />
            </div>
          </details>
        </Show>
      </section>
    </Show>
  </>;
}
