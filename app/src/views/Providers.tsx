import { createEffect, createMemo, createSignal, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { reasonOf } from "../lib/format";
import type { ProfileAction, ProviderInfo } from "../proto";
import { hub } from "../state/hub";
import { profiles, providerModels } from "../state/profiles";
import { confirm } from "../state/ui";
import { t } from "../strings";
import { Select } from "./pick";
import { Button, Field } from "./ui";

const labels = t.settings;

function explain(error: unknown): string {
  const message = reasonOf(error);
  if (message.includes("new key")) return labels.keyChanged;
  if (message.includes("another provider for")) return labels.providerUsed;
  if (message.includes("provider changed")) return labels.providerConflict;
  if (/HTTPS|invalid provider URL/.test(message)) return labels.badAddress;
  return message;
}

export function ProviderSection(): JSX.Element {
  const [machine, setMachine] = createSignal(untrack(() => hub.machines.find((one) => one.online)?.id ?? ""));
  const [items, setItems] = createSignal<ProviderInfo[]>([]);
  const [id, setId] = createSignal("");
  const [name, setName] = createSignal("");
  const [url, setUrl] = createSignal("");
  const [key, setKey] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [status, setStatus] = createSignal("");
  const [error, setError] = createSignal("");
  const online = createMemo(() => hub.machines.some((one) => one.id === machine() && one.online));
  const current = () => items().find((one) => one.id === id());
  const choose = (item?: ProviderInfo) => {
    setId(item?.id ?? "");
    setName(item?.name ?? "");
    setUrl(item?.base_url ?? "");
    setKey("");
    setError("");
    setStatus("");
  };
  let request = 0;
  const run = async (action: ProfileAction) => {
    const generation = ++request;
    setBusy(true);
    setError("");
    setStatus("");
    try {
      if (action.action === "models") {
        const models = await providerModels(machine(), action.id);
        if (generation === request) setStatus(labels.models(models.length));
      } else {
        const result = await profiles(machine(), action, "profiles");
        if (generation !== request) return;
        setItems(result.providers);
        choose(result.providers.find((one) => one.id === result.selected) ?? result.providers[0]);
        if (action.action !== "list") setStatus(labels.saved);
      }
    } catch (error) {
      if (generation === request) setError(explain(error));
    } finally {
      if (generation === request) setBusy(false);
    }
  };
  createEffect(() => [machine(), online()] as const, ([, connected]) => {
    request++;
    choose();
    setItems([]);
    setBusy(false);
    if (connected && hub.provider.local_profiles) void run({ action: "list" });
  });
  const remove = async () => {
    const item = current();
    if (item && await confirm(labels.removeConfirm(item.name), labels.removeProvider) && item === current()) {
      void run({ action: "delete", id: item.id, revision: item.revision });
    }
  };
  const save = (event: SubmitEvent) => {
    event.preventDefault();
    if (busy() || !online()) return;
    void run({ action: "save", id: id() || null, revision: current()?.revision ?? null,
      name: name().trim(), base_url: url().trim(), api_key: key().trim() || null });
  };
  const dirty = () => !!key() || name() !== current()?.name || url() !== current()?.base_url;
  return (
    <form class="form section" onSubmit={save}>
      <h3>{labels.provider}</h3>
      <Select value={machine()} disabled={busy()} label={t.harnessConfig.machine}
        options={hub.machines.map((one) => ({ value: one.id, label: one.name, note: one.online ? "" : t.side.offline }))}
        onChange={setMachine} />
      <p class="muted">{labels.providerHint}</p>
      <Show when={online() && hub.provider.local_profiles}
        fallback={<p class="problem">{online() ? t.bot.oldHub : t.link.machineOffline}</p>}>
        <Select label={labels.provider} value={id()} disabled={busy()}
          options={[...items().map((one) => ({ value: one.id, label: one.name, note: one.base_url })),
            { value: "", label: labels.newProvider, icon: "plus" as const }]}
          onChange={(id) => choose(items().find((one) => one.id === id))} />
        <Field label={labels.providerName}>
          <input value={name()} disabled={busy()} onInput={(event) => setName(event.currentTarget.value)} />
        </Field>
        <Field label={labels.baseUrl} hint={labels.baseUrlHint}>
          <input class="mono" value={url()} disabled={busy()} inputmode="url" autocapitalize="off" spellcheck={false}
            onInput={(event) => setUrl(event.currentTarget.value)} />
        </Field>
        <Field label={labels.apiKey}>
          <input type="password" value={key()} disabled={busy()} autocomplete="new-password"
            placeholder={current()?.key_set && url() === current()?.base_url ? labels.apiKeySet : labels.apiKeyUnset}
            onInput={(event) => setKey(event.currentTarget.value)} />
        </Field>
        <footer class="form-foot">
          <Show when={current()}>
            <Button kind="danger" disabled={busy()} onClick={remove}>{labels.removeProvider}</Button>
            <Button disabled={busy() || dirty()} onClick={() => run({ action: "models", id: id() })}>
              {labels.test}
            </Button>
          </Show>
          <span class="grow" />
          <Button kind="primary" type="submit" disabled={busy() || !name().trim() || !url().trim() || !dirty()}>
            {labels.save}
          </Button>
        </footer>
      </Show>
      <Show when={busy() || status()}><p role="status">{busy() ? labels.waiting : status()}</p></Show>
      <Show when={error()}><p class="problem" role="alert">{error()}</p></Show>
    </form>
  );
}
