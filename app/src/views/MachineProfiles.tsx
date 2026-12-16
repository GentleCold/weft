import { createEffect, createSignal, onCleanup, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { reasonOf } from "../lib/format";
import type { Machine, ProviderInfo } from "../proto";
import { settingsTrail } from "../state/back";
import { profiles } from "../state/profiles";
import { t } from "../strings";
import { Harnesses } from "./Harnesses";
import { type PresetChoice, PresetForm } from "./PresetForm";
import { Providers, ProviderForm } from "./Providers";
import { BusyDots, Icon, IconButton } from "./ui";

interface ProviderChoice { item?: ProviderInfo; choose?: (id: string) => void }

// One machine owns both lists. A provider can serve several harnesses.
// Only the editor that asked for a new provider receives its selection.
export function MachineProfiles(props: {
  machine: Machine; active: boolean; close: () => void; children: JSX.Element;
}) {
  const machine = untrack(() => props.machine.id);
  const [items, show] = createSignal<ProviderInfo[]>([]);
  const [busy, loading] = createSignal(false);
  const [problem, warn] = createSignal("");
  const [providers, tab] = createSignal(false);
  const [preset, edit] = createSignal<PresetChoice>();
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
  const changed = (editor: ProviderChoice, rows: ProviderInfo[], id: string | null) => {
    request++;
    show(rows);
    warn("");
    loading(false);
    if (provider() !== editor) return;
    if (id) editor.choose?.(id);
    change(undefined);
  };
  const title = () => provider() ? provider()!.item ? t.settings.editProvider : t.settings.newProvider
    : preset() ? preset()!.preset ? t.preset.edit : t.preset.create : "";
  const leave = () => provider() ? change(undefined) : edit(undefined);
  createEffect(() => props.active ? [!!preset(), !!provider()] : [], ([editing, adding]) => {
    const trail: (() => void)[] = [];
    if (editing) trail.push(() => edit(undefined));
    if (adding) trail.push(() => change(undefined));
    settingsTrail(trail);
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
      <div class="machine-agents" hidden={providers()}>
        <p class="muted">{t.settings.profileHint}</p>
        <Harnesses machine={props.machine} providers={items()} edit={edit} close={props.close} />
      </div>
      <Show when={providers()}>
        <div class="machine-providers">
          {props.children}
          <Show when={props.machine.online} fallback={<p class="problem">{t.link.machineOffline}</p>}>
            <Show when={!busy()} fallback={<BusyDots />}>
              <Show when={!problem()} fallback={
                <p class="problem" role="alert">{problem()} <button class="link" onClick={load}>{t.attach.retry}</button></p>
              }>
                <Providers machine={machine} items={items()} edit={(item) => change({ item })}
                  use={(provider) => edit({ cli: props.machine.clis[0], provider })} />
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
        <Show when={preset()} keyed>{(choice) =>
          <div hidden={!!provider()}>
            <PresetForm machineId={machine} choice={choice} providers={items()}
              addProvider={(choose) => change({ choose })} onClose={() => { if (preset() === choice) edit(undefined); }} />
          </div>}
        </Show>
        <Show when={provider()} keyed>{(choice) =>
          <ProviderForm machine={machine} item={choice.item} close={leave}
            changed={(rows, id) => changed(choice, rows, id)} />}
        </Show>
      </div>
    </Show>
  </>;
}
