import { createEffect, createSignal, For, Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import { reasonOf } from "../lib/format";
import { newer } from "../lib/update";
import type { Cli, Machine, Reply } from "../proto";
import { targetOfMachine } from "../state/hub";
import { ask } from "../state/sessions";
import { newTerminal } from "../state/terminals";
import { configKeys } from "../state/ui";
import { t } from "../strings";
import { AccountQuota } from "./AccountQuota";
import { HarnessSettings } from "./HarnessSettings";
import { Button, Icon } from "./ui";

type HarnessInfo = Extract<Reply, { kind: "harness" }>;
type HarnessRow = { info?: HarnessInfo; busy?: boolean; problem?: string };

export function Harnesses(props: {
  machine: Machine; close: () => void;
}): JSX.Element {
  const [rows, setRows] = createSignal<Partial<Record<Cli, HarnessRow>>>({});
  const row = (cli: Cli) => rows()[cli];
  const [pending, setting] = createSignal<boolean>();
  const [problem, report] = createSignal("");
  const automatic = (cli: Cli) => pending() ?? row(cli)?.info?.automatic ?? false;
  const clis = () => props.machine.clis;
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
  const login = (cli: Cli) => {
    newTerminal(props.machine.id, "~", { cli, preset_id: null });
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
          <span>
            {t.settings.automaticAll}
            <Show when={known() && active() > 0 && active() < clis().length}>
              <small>{t.settings.partial(active(), clis().length)}</small>
            </Show>
          </span>
        </label>
        <Button onClick={() => clis().forEach((cli) => void manage(cli, true))}
          disabled={!props.machine.online || busy()}>
          {t.settings.checkAll}
        </Button>
      </div>
    </Show>
    <Show when={problem()}><p class="problem" role="alert">{problem()}</p></Show>
    <Show when={!clis().length}><p class="muted">{t.side.noHarness}</p></Show>
    <For each={clis()}>{(cli) => {
      const [preview, setPreview] = createSignal(false);
      const info = () => row(cli)?.info;
      const disabled = () => !props.machine.online || pending() !== undefined || row(cli)?.busy;
      const update = () => {
        const entry = info();
        return entry?.latest && entry.installed && newer(entry.latest, entry.installed) ? entry.latest : "";
      };
      const status = () => row(cli)?.busy ? t.settings.waiting : row(cli)?.problem ? t.settings.retry :
        info()?.installed && info()?.latest ? t.settings.current : t.settings.check;
      return <div class="harness harness-row">
        <div class="harness-title">
          <Icon name={cli} /><strong>{t.cli[cli]}</strong>
          <code>{info()?.installed ?? (info() && t.settings.noVersion)}</code>
        </div>
        <div class="harness-tools">
          <Button onClick={() => setPreview(!preview())}
            disabled={!preview() && !props.machine.online && !configKeys().includes(props.machine.id + "/" + cli)}>
            {preview() ? t.harnessConfig.close : t.harnessConfig.open}
          </Button>
          <button type="button" class="profile-add" disabled={!props.machine.online} onClick={() => login(cli)}>
            {t.settings.login}
          </button>
          <Show when={update()} fallback={
            <Button onClick={() => manage(cli, true)} disabled={disabled()}>{status()}</Button>
          }>{(latest) =>
            <Button onClick={() => manage(cli, true, true)} disabled={disabled()}>
              {row(cli)?.busy ? t.settings.waiting : t.settings.upgrade(latest())}
            </Button>}
          </Show>
        </div>
        <AccountQuota machine={props.machine} cli={cli} />
        <Show when={preview()}>
          <HarnessSettings machine={props.machine.id} cli={cli} />
        </Show>
        <Show when={row(cli)?.problem}>{(text) => <span class="problem">{text()}</span>}</Show>
      </div>;
    }}</For>
  </>;
}
