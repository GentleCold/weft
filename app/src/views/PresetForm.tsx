// Create or edit a preset.

import { createSignal, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { byId } from "../lib/list";
import { reasonOf } from "../lib/format";
import type { Preset, Cli, ProviderInfo } from "../proto";
import { removeConfig, hub, presetInUse, savePreset } from "../state/hub";
import { profiles, providerModels } from "../state/profiles";
import { confirm } from "../state/ui";
import { t } from "../strings";
import { type Choice, Select } from "./pick";
import { Button, Field, Icon, Segmented } from "./ui";

/** `KEY=VALUE` lines to a map; lines without `=` are ignored. */
function parseEnv(text: string): Record<string, string> {
  const env: Record<string, string> = Object.create(null);
  for (const line of text.split("\n")) {
    const at = line.indexOf("=");
    if (at > 0) env[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return env;
}

function formatEnv(env: Record<string, string>): string {
  return Object.entries(env)
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");
}

export interface PresetChoice { cli: Cli; preset?: Preset; provider?: string }

export function PresetForm(props: {
  choice: PresetChoice;
  machineId: string;
  providers: ProviderInfo[];
  addProvider: (choose: (id: string) => void) => void;
  onClose: () => void;
}): JSX.Element {
  // The form starts from the preset as it is now and does not follow later
  // changes. A preset works on its project's machine.
  const start = untrack(() => {
    const { preset, cli, provider } = props.choice;
    const clis = byId(hub.machines, props.machineId)?.clis ?? [];
    return {
      id: preset?.id ?? null,
      machineId: props.machineId,
      model: preset?.model ?? "",
      name: preset?.name ?? "",
      clis: preset ? [preset.cli] : clis,
      cli: preset?.cli ?? cli,
      auth: provider || preset && !preset.native_auth ? "provider" : "native",
      providerId: provider ?? preset?.provider_id ?? "",
      envId: preset?.env_id,
      env: "",
    };
  });
  const editing = start.id !== null;

  const [name, setName] = createSignal(start.name);
  const [cli, setCli] = createSignal(start.cli);
  const [auth, setAuth] = createSignal(start.auth);
  const [selected, setProviderId] = createSignal(start.providerId);
  const providerId = () => selected() || props.providers[0]?.id || "";
  const [model, setModel] = createSignal(start.model);
  const [problem, setProblem] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [env, setEnv] = createSignal(start.env);
  // Few presets need variables of their own: the field shows once asked for.
  const [envOpen, setEnvOpen] = createSignal(start.env !== "");

  const inUse = () => !!start.id && presetInUse(start.id);
  const [original, setOriginal] = createSignal("");
  const copy = () => inUse() && envOpen() && env().trim() !== original().trim();
  const canSave = () => !busy() && start.clis.length && hub.status === "online" &&
    (auth() === "native" || props.providers.some((p) => p.id === providerId()));
  const showEnv = async () => {
    setProblem("");
    if (start.envId) {
      setBusy(true);
      try {
        const result = await profiles(start.machineId, { action: "read_env", id: start.envId }, "environment");
        setEnv(formatEnv(result.env));
        setOriginal(formatEnv(result.env));
      } catch (error) {
        setProblem(reasonOf(error));
        return;
      } finally {
        setBusy(false);
      }
    }
    setEnvOpen(true);
  };
  const submit = async (event: SubmitEvent) => {
    event.preventDefault();
    if (!canSave()) return;
    setBusy(true);
    setProblem("");
    try {
      let envId = start.envId;
      const target = hub.pairing;
      const local = parseEnv(env());
      if (envOpen() && env().trim() !== original().trim()) {
        if (Object.keys(local).some((key) => /^(HOME|HOMEDRIVE|HOMEPATH|USERPROFILE)$/i.test(key))) {
          throw new Error(t.preset.home);
        }
        if (start.envId || Object.keys(local).length) {
          const change = { action: "save_env" as const, base: start.envId ?? null, env: local };
          envId = (await profiles(start.machineId, change, "environment")).id;
        }
      }
      if (hub.pairing !== target || hub.status !== "online") throw new Error(t.link.hubOffline);
      await savePreset({
        id: copy() ? null : start.id, name: name().trim() || model().trim() || t.cli[cli()], machine_id: start.machineId, cli: cli(),
        native_auth: auth() === "native", provider_id: auth() === "provider" ? providerId() || undefined : undefined,
        model: model().trim() || null, env_id: envId,
      });
      props.onClose();
    } catch (error) {
      setProblem(reasonOf(error));
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    if (!start.id || !(await confirm(t.preset.deleteConfirm, t.preset.delete))) return;
    setBusy(true);
    if (await removeConfig(start.id)) props.onClose();
    else setBusy(false);
  };

  return (
    <form class="form" onSubmit={submit}>
      <Field label={t.preset.cli} hint={editing ? t.preset.fixedHint : undefined}>
        <Segmented
          label={t.preset.cli}
          value={cli()}
          options={start.clis.map((value) => ({ value, label: t.cli[value] }))}
          onChange={setCli}
          disabled={editing || busy()}
        />
      </Field>
      <Field label={t.preset.auth} hint={auth() === "native" ? t.preset.nativeHint : undefined}>
        <Segmented label={t.preset.auth} value={auth()} disabled={busy()} options={[
          { value: "provider", label: t.preset.provider }, { value: "native", label: t.preset.native },
        ]} onChange={setAuth} />
      </Field>
      <Show when={auth() === "provider"}>
        <Show when={props.providers.length}
          fallback={<p class="muted">{t.preset.missing}</p>}>
          <Select value={providerId()} label={t.preset.provider} disabled={busy()}
            options={props.providers.map((one) => ({ value: one.id, label: one.name, note: one.base_url }))}
            placeholder={t.preset.missing} onChange={setProviderId} />
        </Show>
        <button type="button" class="profile-add" disabled={busy()} onClick={() => props.addProvider(setProviderId)}>
          <Icon name="plus" />{t.settings.newProvider}
        </button>
      </Show>
      <Field label={t.chat.model} hint={t.chat.presetModelHint}>
        <ModelPicker value={model()} machine={start.machineId} disabled={busy()}
          provider={auth() === "provider" ? providerId() : undefined} onChange={setModel} />
      </Field>
      <Field label={t.preset.name}>
        <input disabled={busy()} value={name()} placeholder={model() || t.cli[cli()]} onInput={(event) => setName(event.currentTarget.value)} />
      </Field>
      <Show
        when={envOpen()}
        fallback={
          <button type="button" class="more-fields" disabled={busy()} onClick={showEnv}>
            <Icon name="chevron" />
            {t.preset.env}
          </button>
        }
      >
        <Field label={t.preset.env} hint={inUse() ? t.preset.used : t.preset.envHint}>
          <textarea
            disabled={busy()} rows="3"
            value={env()}
            onInput={(event) => setEnv(event.currentTarget.value)}
            autocapitalize="off"
            spellcheck={false}
          />
        </Field>
      </Show>
      <Show when={problem()}><p role="alert" class="problem">{problem()}</p></Show>
      <footer class="form-foot">
        <Show when={editing && !inUse()}>
          <Button kind="danger" disabled={busy()} onClick={remove}>
            {t.preset.delete}
          </Button>
        </Show>
        <span class="grow" />
        <Button onClick={props.onClose}>{t.common.cancel}</Button>
        <Button kind="primary" type="submit" disabled={!canSave()}>
          {copy() ? t.preset.saveCopy : t.preset.save}
        </Button>
      </footer>
    </form>
  );
}

export function ModelPicker(props: {
  value: string; machine: string; provider?: string; disabled: boolean; defaultModel?: string | null;
  onChange: (model: string) => void;
}): JSX.Element {
  const [catalog, setCatalog] = createSignal<{ id: string; models: string[] }>();
  const source = () => props.provider;
  let loading: string | undefined;
  const refreshModels = async () => {
    const id = source();
    if (!id || loading === id) return;
    loading = id;
    try {
      const models = await providerModels(props.machine, id);
      if (source() === id) setCatalog({ id, models });
    } catch {
      // Custom model ids remain usable when the provider has no list.
    } finally {
      if (loading === id) loading = undefined;
    }
  };
  const modelChoices = (): Choice[] => {
    const list = catalog();
    const models = new Set(list && list.id === source() ? list.models : []);
    if (props.defaultModel) models.add(props.defaultModel);
    if (props.value) models.add(props.value);
    return [{ value: "", label: t.chat.cliModel }, ...Array.from(models, (value) => ({ value, label: value }))];
  };
  return <Select value={props.value} options={modelChoices()} disabled={props.disabled} label={t.chat.model}
    find={t.chat.findModel} custom={(value) => ({ value, label: value, note: t.chat.useModel })}
    onOpen={refreshModels} onChange={props.onChange} />;
}
