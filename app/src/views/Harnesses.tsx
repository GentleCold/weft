import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import { accountChoices } from "../lib/accounts";
import { reasonOf } from "../lib/format";
import { newer } from "../lib/update";
import type { Cli, Machine, Reply } from "../proto";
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
type HarnessRow = { info?: HarnessInfo; busy?: boolean; problem?: string };

export function Harnesses(props: {
  machine: Machine; edit: (choice: PresetChoice) => void; close: () => void;
}): JSX.Element {
  const [rows, setRows] = createSignal<Partial<Record<Cli, HarnessRow>>>({});
  const row = (cli: Cli) => rows()[cli];
  const [pending, setting] = createSignal<boolean>();
  const [problem, report] = createSignal("");
  const automatic = (cli: Cli) => pending() ?? row(cli)?.info?.automatic ?? false;
  const clis = () => props.machine.clis;
  const configs = createMemo(() => hub.presets.filter((p) => p.machine_id === props.machine.id));
  const groups = createMemo(() => [...new Set([...clis(), ...configs().map((p) => p.cli)])]);
  const active = () => clis().filter(automatic).length;
  const busy = () => pending() !== undefined || clis().some((cli) => row(cli)?.busy);
  const known = () => clis().every((cli) => row(cli)?.info);
  const manage = async (cli: Cli, check = false, install = false) => {
    const target = targetOfMachine(props.machine.id);
    if (!target || !props.machine.online || row(cli)?.busy) return;
    const info = row(cli)?.info;
    const update = (next: HarnessRow) => setRows((all) => ({ ...all, [cli]: next }));
    update({ info, busy: true });
    try {
      const answer = await ask(target, { kind: "harness", cli, check, install, automatic: null }, "harness");
      update({ info: { ...answer, latest: answer.latest ?? info?.latest ?? null } });
    } catch (error) {
      update({ info, problem: reasonOf(error) });
    }
  };
  const setAll = async (enabled: boolean) => {
    const target = targetOfMachine(props.machine.id);
    const cli = clis()[0];
    if (!target || !cli || !props.machine.online || busy()) return;
    setting(enabled);
    report("");
    try {
      const { automatic } = await ask(target,
        { kind: "harness", cli, check: false, install: false, automatic: enabled }, "harness");
      setRows((before) => {
        const next = { ...before };
        for (const key of clis()) {
          const info = before[key]?.info;
          if (info) next[key] = { ...before[key], info: { ...info, automatic } };
        }
        return next;
      });
    } catch (error) {
      report(reasonOf(error));
      for (const key of clis()) void manage(key);
    } finally {
      setting(undefined);
    }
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
    <Show when={clis().length > 0}>
      <div class="harness-actions harness-all">
        <label>
          <input type="checkbox" checked={known() && active() === clis().length}
            prop:indeterminate={active() > 0 && active() < clis().length}
            disabled={!props.machine.online || busy() || !known()}
            onChange={(event) => setAll(event.currentTarget.checked)} />
          {t.settings.automaticAll}
          <Show when={known() && active() > 0 && active() < clis().length}>
            <small>{t.settings.partial(active(), clis().length)}</small>
          </Show>
        </label>
        <Button onClick={() => clis().forEach((cli) => void manage(cli, true))}
          disabled={!props.machine.online || busy()}>
          {t.settings.checkAll}
        </Button>
      </div>
    </Show>
    <Show when={problem()}><p class="problem" role="alert">{problem()}</p></Show>
    <Show when={!groups().length}><p class="muted">{t.side.noHarness}</p></Show>
    <For each={groups()}>{(cli) => {
      const [preview, setPreview] = createSignal(false);
      const [account, setAccount] = createSignal(false);
      const [preset, choosePreset] = createSignal("");
      const [cwd, chooseDir] = createSignal("~");
      const installed = () => clis().includes(cli);
      const members = createMemo(() =>
        accountChoices(props.machine.id, [], configs().filter((p) => p.cli === cli), []));
      const presets = () => members().filter((p) => p.native_auth && p.env_id);
      const directories = () => Array.from(new Set([
        ...hub.sessions.filter((s) => s.preset_id === preset()).map((s) => s.cwd),
        ...hub.projects.filter((p) => p.machine_id === props.machine.id).map((p) => p.cwd),
      ]));
      const info = () => row(cli)?.info;
      const disabled = () => !props.machine.online || pending() !== undefined || row(cli)?.busy;
      return <div class="harness harness-row">
        <div class="harness-title">
          <CliChip cli={cli} />
          <code>{installed() ? info()?.installed ?? (info() && t.settings.noVersion) : t.settings.unavailable}</code>
          <span class="grow" />
        </div>
        <Show when={presets().length}>
          <div class="profile-list account-list">
            <For each={presets()} keyed={(entry) => entry.id}>{(entry) =>
              <button type="button" class="profile-row" title={t.preset.edit}
                onClick={() => props.edit({ cli, preset: { ...entry() } })}>
                <Icon name="shuttle" />
                <span>{t.settings.account(entry().name, entry().id)}</span>
                <Icon name="edit" />
              </button>}
            </For>
          </div>
        </Show>
        <Show when={installed()}>
          <div class="harness-tools">
            <span class="grow" />
            <Button onClick={() => { setPreview(!preview()); setAccount(false); }}
              disabled={!preview() && !props.machine.online && !configKeys().includes(props.machine.id + "/" + cli)}>
              {preview() ? t.harnessConfig.close : t.harnessConfig.open}
            </Button>
            <button type="button" class="profile-add" aria-expanded={account() ? "true" : "false"}
              onClick={() => { setAccount(!account()); setPreview(false); }}>
              <Icon name="lock" />{t.settings.login}
            </button>
            <Button onClick={() => manage(cli, true)} disabled={disabled()}>
              {row(cli)?.busy ? t.settings.waiting : row(cli)?.problem ? t.settings.retry : t.settings.check}
            </Button>
          </div>
          <Show when={account()}>
            <div class="harness-config">
              <Show when={presets().length && cli !== "agy"}>
              <Select label={t.settings.loginProfile} value={preset()} options={[
                { value: "", label: t.settings.machineDefault },
                ...presets().map((b) => ({ value: b.id, label: t.settings.account(b.name, b.id) })),
              ]} onChange={(id) => { choosePreset(id); chooseDir("~"); }} />
              <Show when={preset() && directories().length}>
                <Select label={t.settings.loginDirectory} value={cwd()} options={[
                  { value: "~", label: t.term.home },
                  ...directories().map((value) => ({ value, label: value })),
                ]} onChange={chooseDir} />
                <p class="muted">{t.settings.loginHome}</p>
              </Show>
              </Show>
              <div class="harness-actions">
              <button type="button" class="profile-add" onClick={() => props.edit({ cli })}>
                <Icon name="plus" />{t.settings.addProfile}
              </button>
              <span class="grow" />
              <Button kind="primary" disabled={!props.machine.online}
                onClick={() => login(cli, preset(), cwd())}>{t.settings.openLogin}</Button>
              </div>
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
