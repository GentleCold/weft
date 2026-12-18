import { createEffect, createSignal, onCleanup, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { reasonOf } from "../lib/format";
import type { Machine, ProviderInfo } from "../proto";
import { settingsTrail } from "../state/back";
import { profiles } from "../state/profiles";
import { t } from "../strings";
import { Harnesses } from "./Harnesses";
import { Providers, ProviderForm } from "./Providers";
import { BusyDots, Icon, IconButton } from "./ui";

interface ProviderChoice { item?: ProviderInfo }

// One machine owns both lists. A provider can serve several harnesses.
export function MachineProfiles(props: {
  machine: Machine; active: boolean; close: () => void; children: JSX.Element;
}) {
  const machine = untrack(() => props.machine.id);
  const [items, show] = createSignal<ProviderInfo[]>([]);
  const [busy, loading] = createSignal(false);
  const [problem, warn] = createSignal("");
  const [providers, tab] = createSignal(false);
  const [provider, change] = createSignal<ProviderChoice>();
  let request = 0;
  const load = async () => {
    const token = ++request;
    loading(true);
    warn("");
    try {
      const result = await profiles(machine, { action: "list" }, "profiles");
      if (request === token) show(result.providers);
    } catch (error) {
      if (request === token) warn(reasonOf(error));
    } finally {
      if (request === token) loading(false);
    }
  };
  createEffect(() => props.machine.online, (online) => {
    request++;
    loading(false);
    if (online) void untrack(load);
  });
  onCleanup(() => request++);
  const changed = (editor: ProviderChoice, rows: ProviderInfo[]) => {
    request++;
    show(rows);
    warn("");
    loading(false);
    if (provider() !== editor) return;
    change(undefined);
  };
  const title = () => provider() ? provider()!.item ? t.settings.editProvider : t.settings.newProvider
    : "";
  const leave = () => change(undefined);
  createEffect(() => props.active && !!provider(), (adding) => {
    settingsTrail(adding ? [leave] : []);
    return () => { settingsTrail([]); };
  });
  return <>
    <div hidden={!!title()}>
      <nav class="machine-tabs" aria-label={props.machine.name}>
        <button aria-pressed={providers() ? "false" : "true"} onClick={() => tab(false)}>
          <Icon name="shuttle" />{t.settings.harnesses}
        </button>
        <button aria-pressed={providers() ? "true" : "false"} onClick={() => tab(true)}>
          <Icon name="globe" />{t.settings.provider}
        </button>
      </nav>
      <div class="machine-agents machine-accounts" hidden={providers()}>
        <Harnesses machine={props.machine} close={props.close} />
      </div>
      <Show when={providers()}>
        <div class="machine-providers">
          {props.children}
          <Show when={props.machine.online} fallback={<p class="problem">{t.link.machineOffline}</p>}>
            <Show when={!busy()} fallback={<BusyDots />}>
              <Show when={!problem()} fallback={
                <p class="problem" role="alert">{problem()} <button class="link" onClick={load}>{t.attach.retry}</button></p>
              }>
                <Providers items={items()} edit={(item) => change({ item })} />
              </Show>
            </Show>
          </Show>
        </div>
      </Show>
    </div>
    <Show when={title()}>
      <div class="profile-detail">
        <div class="profile-heading">
          <IconButton icon="back" label={t.chat.back} onClick={leave} /><h3>{title()}</h3>
        </div>
        <Show when={provider()} keyed>{(choice) =>
          <ProviderForm machine={machine} item={choice.item} close={leave}
            changed={(rows) => changed(choice, rows)} />}
        </Show>
      </div>
    </Show>
  </>;
}
