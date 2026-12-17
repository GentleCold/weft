import { createSignal, For, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { reasonOf } from "../lib/format";
import type { Preset, ProfileAction, ProviderInfo } from "../proto";
import { hub } from "../state/hub";
import { profiles, providerModels } from "../state/profiles";
import { confirm } from "../state/ui";
import { t } from "../strings";
import { Button, Field, Icon } from "./ui";

const labels = t.settings;

function explain(error: unknown): string {
  const message = reasonOf(error);
  if (message.includes("new key")) return labels.keyChanged;
  if (message.includes("another provider for")) return labels.providerUsed;
  if (message.includes("provider changed")) return labels.providerConflict;
  if (/HTTPS|invalid provider URL/.test(message)) return labels.badAddress;
  return message;
}

export function Providers(props: {
  machine: string; items: ProviderInfo[]; edit: (item?: ProviderInfo) => void; configure: (preset: Preset) => void;
}): JSX.Element {
  return <div class="provider-list">
    <p class="muted">{labels.providerHint}</p>
    <For each={props.items} keyed={(provider) => provider.id}>{(item) => {
      const used = () => hub.presets.filter((p) => p.machine_id === props.machine && p.provider_id === item().id);
      const harnesses = () => [...new Set(used().map((p) => t.cli[p.cli]))].join(" · ");
      return <div class="provider-row">
        <button type="button" class="profile-row" onClick={() => props.edit(item())}>
          <Icon name="globe" />
          <span>
            <strong>{item().name}</strong>
            <small class="mono" title={item().base_url}>{item().base_url}</small>
          </span>
          <Show when={used().length}>
            <small>{harnesses()}</small>
          </Show>
          <Icon name="edit" />
        </button>
        <Show when={used().length}>
          <details class="provider-bindings">
            <summary>{labels.bindings}</summary>
            <For each={used()} keyed={(p) => p.id}>{(preset) =>
              <button type="button" class="profile-row" onClick={() => props.configure({ ...preset() })}>
                {t.cli[preset().cli]} · {labels.account(preset().name, preset().id)}
                <Icon name="edit" />
              </button>}
            </For>
          </details>
        </Show>
      </div>;
    }}</For>
    <button type="button" class="profile-add" onClick={() => props.edit()}>
      <Icon name="plus" />{labels.newProvider}
    </button>
  </div>;
}

export function ProviderForm(props: {
  machine: string; item?: ProviderInfo; close: () => void;
  changed: (items: ProviderInfo[], id: string | null) => void;
}): JSX.Element {
  // Keep the revision we opened. A reconnect must not replace an unsaved
  // key, or let this edit overwrite another client's newer revision.
  const item = untrack(() => props.item);
  const [url, setUrl] = createSignal(item?.base_url ?? "");
  const [key, setKey] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [status, setStatus] = createSignal("");
  const [error, setError] = createSignal("");
  const online = () => hub.machines.some((one) => one.id === props.machine && one.online);
  const disabled = () => busy() || !online();
  const dirty = () => !!key() || url() !== item?.base_url;
  const valid = () => !disabled() && url().trim() && dirty();
  const run = async (action: ProfileAction) => {
    if (disabled()) return;
    setBusy(true);
    setError("");
    setStatus("");
    try {
      if (action.action === "models") {
        const models = await providerModels(props.machine, action.id);
        setStatus(labels.models(models.length));
      } else {
        const result = await profiles(props.machine, action, "profiles");
        setKey("");
        props.changed(result.providers, result.selected);
      }
    } catch (error) {
      setError(explain(error));
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    if (item && await confirm(labels.removeConfirm(item.name), labels.removeProvider)) {
      void run({ action: "delete", id: item.id, revision: item.revision });
    }
  };
  const save = (event: SubmitEvent) => {
    event.preventDefault();
    if (valid()) void run({ action: "save", id: item?.id ?? null, revision: item?.revision ?? null,
      name: item?.base_url === url().trim() ? item.name : "", base_url: url().trim(), api_key: key().trim() || null });
  };
  return (
    <form class="form" onSubmit={save}>
      <Field label={labels.baseUrl} hint={labels.baseUrlHint}>
        <input class="mono" value={url()} disabled={busy()} inputmode="url" autocapitalize="off" spellcheck={false}
          onInput={(event) => setUrl(event.currentTarget.value)} />
      </Field>
      <Field label={labels.apiKey} hint={labels.providerHint}>
        <input type="password" value={key()} disabled={busy()} autocomplete="new-password"
          placeholder={item?.key_set && url() === item.base_url ? labels.apiKeySet : labels.apiKeyUnset}
          onInput={(event) => setKey(event.currentTarget.value)} />
      </Field>
      <Show when={busy() || status()}><p role="status">{busy() ? labels.waiting : status()}</p></Show>
      <Show when={error() || !online()}><p class="problem" role="alert">{error() || t.link.machineOffline}</p></Show>
      <footer class="form-foot">
        <Show when={item}>
          <Button kind="danger" disabled={disabled()} onClick={remove}>{labels.removeProvider}</Button>
          <Button disabled={disabled() || dirty()} onClick={() => run({ action: "models", id: item!.id })}>
            {labels.test}
          </Button>
        </Show>
        <span class="grow" />
        <Button onClick={props.close}>{t.common.cancel}</Button>
        <Button kind="primary" type="submit" disabled={!valid()}>{labels.save}</Button>
      </footer>
    </form>
  );
}
