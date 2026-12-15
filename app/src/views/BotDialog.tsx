// Create or edit a bot.

import { createSignal, onSettled, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { byId } from "../lib/list";
import { reasonOf } from "../lib/format";
import type { Bot, Cli, ProviderInfo } from "../proto";
import { deleteBot, hub, legacyModels, saveBot } from "../state/hub";
import { profiles, providerModels } from "../state/profiles";
import { confirm } from "../state/ui";
import { t } from "../strings";
import { type Choice, Select } from "./pick";
import { Button, Dialog, Field, Icon, Segmented } from "./ui";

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

export function BotDialog(props: { bot: Bot | null; cli?: Cli; machineId: string; onClose: () => void }): JSX.Element {
  // The form starts from the bot as it is now and does not follow later
  // changes. A bot works on its project's machine.
  const start = untrack(() => {
    const bot = props.bot;
    const clis = byId(hub.machines, props.machineId)?.clis ?? [];
    return {
      id: bot?.id ?? null,
      machineId: props.machineId,
      model: bot?.model ?? "",
      name: bot?.name ?? "",
      clis: bot ? [bot.cli] : clis,
      cli: bot?.cli ?? props.cli ?? clis[0] ?? ("claude" as Cli),
      auth: !bot || bot.native_auth ? "native" : "provider",
      legacy: !!bot && !bot.native_auth && !bot.provider_id,
      providerId: bot?.provider_id ?? "",
      envId: bot?.env_id,
      env: formatEnv(bot?.env ?? {}),
    };
  });
  const editing = start.id !== null;

  const [name, setName] = createSignal(start.name);
  const [cli, setCli] = createSignal(start.cli);
  const [auth, setAuth] = createSignal(start.auth);
  const [providers, setProviders] = createSignal<ProviderInfo[]>([]);
  const [providerId, setProviderId] = createSignal(start.providerId);
  const [model, setModel] = createSignal(start.model);
  const [catalog, setCatalog] = createSignal<{ id: string; models: string[] }>();
  const source = () => auth() === "provider" ? providerId() : undefined;
  let loading: string | undefined;
  const refreshModels = async () => {
    const id = source();
    if (id === undefined || loading === id) return;
    loading = id;
    try {
      const models = id ? await providerModels(start.machineId, id) : await legacyModels();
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
    if (model()) models.add(model());
    return [{ value: "", label: t.chat.cliModel }, ...Array.from(models, (value) => ({ value, label: value }))];
  };
  const [problem, setProblem] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [env, setEnv] = createSignal(start.env);
  // Few bots need variables of their own: the field shows once asked for.
  const [envOpen, setEnvOpen] = createSignal(start.env !== "");

  const canSave = () => !busy() && start.clis.length && hub.status === "online" &&
    (auth() === "native" || !!providerId() || start.legacy);
  onSettled(() => {
    if (!hub.provider.local_profiles) return;
    void profiles(start.machineId, { action: "list" }, "profiles")
      .then((result) => {
        setProviders(result.providers);
        if (!start.legacy && !start.providerId) setProviderId(result.providers[0]?.id ?? "");
      })
      .catch((error) => setProblem(reasonOf(error)));
  });
  const showEnv = async () => {
    setProblem("");
    if (start.envId) {
      setBusy(true);
      try {
        const result = await profiles(start.machineId, { action: "read_env", id: start.envId }, "environment");
        setEnv(formatEnv(result.env));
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
      if (envOpen()) {
        if (!hub.provider.local_profiles && Object.keys(local).length) throw new Error(t.bot.oldHub);
        envId = Object.keys(local).length
          ? (await profiles(start.machineId, { action: "save_env", env: local }, "environment")).id : undefined;
      }
      if (hub.pairing !== target || hub.status !== "online") throw new Error(t.link.hubOffline);
      saveBot({
        id: start.id, name: name().trim() || model().trim() || t.cli[cli()], machine_id: start.machineId, cli: cli(),
        native_auth: auth() === "native", provider_id: auth() === "provider" ? providerId() || undefined : undefined,
        model: model().trim() || null, env_id: envId, env: {},
      });
      props.onClose();
    } catch (error) {
      setProblem(reasonOf(error));
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    if (!start.id || !(await confirm(t.bot.deleteConfirm, t.bot.delete))) return;
    deleteBot(start.id);
    props.onClose();
  };

  return (
    <Dialog title={editing ? t.bot.edit : t.bot.create} onClose={props.onClose}>
      <form class="form" onSubmit={submit}>
        <Field label={t.bot.cli} hint={editing ? t.bot.fixedHint : undefined}>
          <Segmented
            value={cli()}
            options={start.clis.map((value) => ({ value, label: t.cli[value] }))}
            onChange={setCli}
            disabled={editing || busy()}
          />
        </Field>
        <Field label={t.bot.auth} hint={auth() === "native" ? t.bot.nativeHint : undefined}>
          <Segmented value={auth()} disabled={busy()} options={[
            { value: "provider", label: t.bot.provider }, { value: "native", label: t.bot.native },
          ]} onChange={setAuth} />
        </Field>
        <Show when={auth() === "provider"}>
          <Show when={providers().length || start.legacy}
            fallback={<p class="muted">{hub.provider.local_profiles ? t.bot.missing : t.bot.oldHub}</p>}>
            <Select value={providerId()} label={t.bot.provider} disabled={busy()}
              options={[...(start.legacy ? [{ value: "", label: t.bot.legacy }] : []),
                ...providers().map((one) => ({ value: one.id, label: one.name, note: one.base_url }))]}
              onChange={setProviderId} />
          </Show>
        </Show>
        <Field label={t.chat.model} hint={t.chat.botModelHint}>
          <Select value={model()} options={modelChoices()} disabled={busy()} label={t.chat.model}
            find={t.chat.findModel} custom={(value) => ({ value, label: value, note: t.chat.useModel })}
            onOpen={refreshModels} onChange={setModel} />
        </Field>
        <Field label={t.bot.name}>
          <input disabled={busy()} value={name()} placeholder={model() || t.cli[cli()]} onInput={(event) => setName(event.currentTarget.value)} />
        </Field>
        <Show
          when={envOpen()}
          fallback={
            <button type="button" class="more-fields" disabled={busy()} onClick={showEnv}>
              <Icon name="chevron" />
              {t.bot.env}
            </button>
          }
        >
          <Field label={t.bot.env} hint={t.bot.envHint}>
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
          <Show when={editing}>
            <Button kind="danger" disabled={busy()} onClick={remove}>
              {t.bot.delete}
            </Button>
          </Show>
          <span class="grow" />
          <Button onClick={props.onClose}>{t.common.cancel}</Button>
          <Button kind="primary" type="submit" disabled={!canSave()}>
            {t.bot.save}
          </Button>
        </footer>
      </form>
    </Dialog>
  );
}
