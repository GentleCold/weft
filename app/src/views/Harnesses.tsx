import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import { reasonOf } from "../lib/format";
import { presetName } from "../lib/names";
import { newer } from "../lib/update";
import type { Cli, Machine, ProviderInfo, Reply } from "../proto";
import { hub, targetOfMachine } from "../state/hub";
import { ask } from "../state/sessions";
import { newTerminal } from "../state/terminals";
import { configKeys } from "../state/ui";
import { t } from "../strings";
import { HarnessSettings } from "./HarnessSettings";
import type { PresetChoice } from "./PresetForm";
import { Select } from "./pick";
import { Button, CliChip, Icon } from "./ui";

type HarnessInfo = Extract<Reply, { kind: "harness" }>;
type HarnessRow = { info?: HarnessInfo; busy?: boolean; problem?: string; pending?: boolean };

export function Harnesses(props: {
  machine: Machine; providers: ProviderInfo[]; edit: (choice: PresetChoice) => void; close: () => void;
}): JSX.Element {
  const [rows, setRows] = createSignal<Partial<Record<Cli, HarnessRow>>>({});
  const row = (cli: Cli) => rows()[cli];
  const automatic = (cli: Cli) => row(cli)?.pending ?? row(cli)?.info?.automatic ?? false;
  const clis = () => props.machine.clis;
  const configs = createMemo(() => hub.presets.filter((p) => p.machine_id === props.machine.id));
  const groups = createMemo(() => [...new Set([...clis(), ...configs().map((p) => p.cli)])]);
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
      const installed = enabled === null ? answer.installed : info?.installed ?? null;
      update({ info: { ...answer, installed, latest: answer.latest ?? info?.latest ?? null } });
    } catch (error) {
      // The daemon can have committed a preference before a disconnect.
      // Show it as unknown until the next successful status request.
      update({ info: enabled === null ? info : undefined, problem: reasonOf(error) });
    }
  };
  const all = (enabled?: boolean) => {
    // Another device may have changed even the settings that appear to match.
    for (const cli of clis()) void manage(cli, enabled === undefined, false, enabled);
  };
  createEffect(() => props.machine.online && clis().join(","), (online) => {
    if (!online) return;
    // Let the connection state settle before starting the version probes.
    let current = true;
    queueMicrotask(() => { if (current) for (const cli of clis()) void manage(cli); });
    return () => { current = false; };
  });
  const login = (cli: Cli, preset = "", cwd = "~") => {
    newTerminal(props.machine.id, cwd, { cli, preset_id: preset || null });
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
    <Show when={!groups().length}><p class="muted">{t.side.noHarness}</p></Show>
    <For each={groups()}>{(cli) => {
      const [preview, setPreview] = createSignal(false);
      const [account, setAccount] = createSignal(false);
      const [preset, choosePreset] = createSignal("");
      const [cwd, chooseDir] = createSignal("~");
      const installed = () => clis().includes(cli);
      const members = createMemo(() => configs().filter((p) => p.cli === cli));
      const presets = () => members().filter((p) => p.native_auth);
      const directories = () => Array.from(new Set([
        ...hub.sessions.filter((s) => s.preset_id === preset()).map((s) => s.cwd),
        ...hub.projects.filter((p) => p.machine_id === props.machine.id).map((p) => p.cwd),
      ]));
      const info = () => row(cli)?.info;
      const disabled = () => !props.machine.online || row(cli)?.busy;
      return <div class="harness">
        <div class="harness-title">
          <CliChip cli={cli} />
          <code>{installed() ? info()?.installed ?? (info() && t.settings.noVersion) : t.settings.unavailable}</code>
          <span class="grow" />
          <Show when={installed() && info()}>
            <label><input type="checkbox" checked={automatic(cli)} disabled={disabled()}
              onChange={(event) => manage(cli, false, false, event.currentTarget.checked)} />{t.settings.automatic}</label>
          </Show>
        </div>
        <div class="profile-list">
          <For each={members()} keyed={(entry) => entry.id}>{(entry) => {
            const provider = () => props.providers.find((one) => one.id === entry().provider_id);
            return <button type="button" class="profile-row" title={t.side.editPreset}
              onClick={() => props.edit({ cli, preset: { ...entry() } })}>
              <Icon name="shuttle" />
              <span>
                <strong>{presetName(entry())}</strong>
                <Show when={entry().model !== presetName(entry())}>
                  <small>{entry().model || t.chat.cliModel}</small>
                </Show>
              </span>
              <small>{entry().native_auth ? t.preset.native : provider()?.name || t.preset.provider}</small>
              <Icon name="edit" />
            </button>;
          }}</For>
        </div>
        <Show when={installed()}>
          <div class="harness-tools">
            <button type="button" class="profile-add" onClick={() => props.edit({ cli })}
              aria-label={t.side.newPresetIn(t.cli[cli])}>
              <Icon name="plus" />{t.settings.addProfile}
            </button>
            <span class="grow" />
            <Button onClick={() => setPreview(!preview())}
              disabled={!preview() && !props.machine.online && !configKeys().includes(props.machine.id + "/" + cli)}>
              {preview() ? t.harnessConfig.close : t.harnessConfig.open}
            </Button>
            <Button onClick={() => presets().length && cli !== "agy" ? setAccount(!account()) : login(cli)}
              disabled={!props.machine.online}>{t.settings.login}</Button>
            <Button onClick={() => manage(cli, true)} disabled={disabled()}>
              {row(cli)?.busy ? t.settings.waiting : row(cli)?.problem ? t.settings.retry : t.settings.check}
            </Button>
          </div>
          <Show when={account()}>
            <div class="harness-config">
              <Select label={t.settings.loginProfile} value={preset()} options={[
                { value: "", label: t.settings.machineDefault },
                ...presets().map((b) => ({ value: b.id, label: presetName(b) })),
              ]} onChange={(id) => { choosePreset(id); chooseDir("~"); }} />
              <Show when={preset() && directories().length}>
                <Select label={t.settings.loginDirectory} value={cwd()} options={[
                  { value: "~", label: t.term.home },
                  ...directories().map((value) => ({ value, label: value })),
                ]} onChange={chooseDir} />
                <p class="muted">{t.settings.loginHome}</p>
              </Show>
              <Button kind="primary" disabled={!props.machine.online}
                onClick={() => login(cli, preset(), cwd())}>{t.settings.openLogin}</Button>
            </div>
          </Show>
          <Show when={info()}>{(seen) => (
            <Show when={seen().installed && seen().latest}>{(latest) => (
              <div class="harness-actions">
                <Show when={newer(latest(), seen().installed!)} fallback={<span>{t.settings.current}</span>}>
                  <Button onClick={() => manage(cli, true, true)} disabled={disabled()}>
                    {t.settings.upgrade(latest())}
                  </Button>
                </Show>
              </div>
            )}</Show>
          )}</Show>
          <Show when={preview()}>
            <HarnessSettings machine={props.machine.id} cli={cli} />
          </Show>
          <Show when={row(cli)?.problem}>{(text) => <span class="problem">{text()}</span>}</Show>
        </Show>
      </div>;
    }}</For>
  </>;
}
