// Create or edit a bot.

import { createMemo, createSignal, For, onSettled, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import type { Bot, Cli, PermissionMode } from "../proto";
import { byId } from "../lib/list";
import { deleteBot, hub, listModels, saveBot } from "../state/hub";
import { confirm } from "../state/ui";
import { t } from "../strings";
import { AvatarPicker } from "./avatar";
import { Button, Dialog, Field, Segmented } from "./ui";

const MODES: PermissionMode[] = ["ask", "auto", "full"];

/** `KEY=VALUE` lines to a map; lines without `=` are ignored. */
function parseEnv(text: string): Record<string, string> {
  const env: Record<string, string> = {};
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

export function BotDialog(props: { bot: Bot | null; onClose: () => void }): JSX.Element {
  // The form starts from the bot as it is now, or from the first machine
  // that is online, and does not follow later changes.
  const start = untrack(() => {
    const bot = props.bot;
    const machine = hub.machines.find((entry) => entry.online) ?? hub.machines[0];
    return {
      id: bot?.id ?? null,
      name: bot?.name ?? "",
      machineId: bot?.machine_id ?? machine?.id ?? "",
      cli: bot?.cli ?? machine?.clis[0] ?? ("claude" as Cli),
      cwd: bot?.cwd ?? "~",
      model: bot?.model ?? "",
      // Unattended by default: a session should not stall on a prompt nobody sees.
      permission: bot?.permission ?? ("full" as PermissionMode),
      env: formatEnv(bot?.env ?? {}),
      avatar: bot?.avatar ?? null,
      modelsKnown: hub.provider.key_set,
    };
  });
  const editing = start.id !== null;

  const [name, setName] = createSignal(start.name);
  const [machineId, setMachineId] = createSignal(start.machineId);
  const [cli, setCli] = createSignal(start.cli);
  const [cwd, setCwd] = createSignal(start.cwd);
  const [model, setModel] = createSignal(start.model);
  const [permission, setPermission] = createSignal(start.permission);
  const [env, setEnv] = createSignal(start.env);
  const [avatar, setAvatar] = createSignal<number | null>(start.avatar);
  const [models, setModels] = createSignal<string[]>([]);
  const [modelsProblem, setModelsProblem] = createSignal("");

  const machine = createMemo(() => byId(hub.machines, machineId()));
  const chooseMachine = (id: string) => {
    setMachineId(id);
    const clis = byId(hub.machines, id)?.clis ?? [];
    if (!clis.includes(cli()) && clis[0]) setCli(clis[0]);
  };

  onSettled(() => {
    if (!start.modelsKnown) return;
    listModels()
      .then(setModels)
      .catch((error: Error) => setModelsProblem(t.bot.modelsFailed(error.message)));
  });

  const submit = (event: SubmitEvent) => {
    event.preventDefault();
    saveBot({
      id: start.id,
      name: name().trim(),
      machine_id: machineId(),
      cli: cli(),
      cwd: cwd().trim(),
      model: model().trim() || null,
      permission: permission(),
      env: parseEnv(env()),
      avatar: avatar(),
    });
    props.onClose();
  };
  const remove = async () => {
    if (!start.id || !(await confirm(t.bot.deleteConfirm, t.bot.delete))) return;
    deleteBot(start.id);
    props.onClose();
  };

  return (
    <Dialog title={editing ? t.bot.edit : t.bot.create} onClose={props.onClose}>
      <form class="form" onSubmit={submit}>
        <Field label={t.bot.name}>
          <input value={name()} onInput={(event) => setName(event.currentTarget.value)} required />
        </Field>
        <Field label={t.bot.avatar} hint={avatar() === null ? t.bot.avatarHint : undefined}>
          <AvatarPicker value={avatar()} onChange={setAvatar} />
        </Field>
        <Field label={t.bot.machine} hint={editing ? t.bot.fixedHint : undefined}>
          <select value={machineId()} disabled={editing} onChange={(event) => chooseMachine(event.currentTarget.value)}>
            <For each={hub.machines}>
              {(entry) => (
                <option value={entry.id}>
                  {entry.name}
                  {entry.online ? "" : `（${t.settings.offline}）`}
                </option>
              )}
            </For>
          </select>
        </Field>
        <Field label={t.bot.cli}>
          <Segmented
            value={cli()}
            options={(machine()?.clis ?? [cli()]).map((value) => ({ value, label: t.cli[value] }))}
            onChange={setCli}
            disabled={editing}
          />
        </Field>
        <Field label={t.bot.cwd} hint={t.bot.cwdHint}>
          <input
            class="mono"
            value={cwd()}
            onInput={(event) => setCwd(event.currentTarget.value)}
            autocapitalize="off"
            spellcheck={false}
            required
          />
        </Field>
        <Field
          label={t.bot.model}
          hint={modelsProblem() || (models().length > 0 ? t.bot.modelsCaveat : t.bot.modelHint)}
        >
          <input
            class="mono"
            value={model()}
            onInput={(event) => setModel(event.currentTarget.value)}
            list="bot-models"
            autocapitalize="off"
            spellcheck={false}
          />
          <datalist id="bot-models">
            <For each={models()}>{(id) => <option value={id} />}</For>
          </datalist>
        </Field>
        <Field label={t.bot.permission} hint={t.permission[permission()].hint}>
          <Segmented
            value={permission()}
            options={MODES.map((value) => ({ value, label: t.permission[value].label }))}
            onChange={setPermission}
          />
        </Field>
        <Field label={t.bot.env} hint={t.bot.envHint}>
          <textarea
            rows="3"
            value={env()}
            onInput={(event) => setEnv(event.currentTarget.value)}
            autocapitalize="off"
            spellcheck={false}
          />
        </Field>
        <footer class="form-foot">
          <Show when={editing}>
            <Button kind="danger" onClick={remove}>
              {t.bot.delete}
            </Button>
          </Show>
          <span class="grow" />
          <Button onClick={props.onClose}>{t.common.cancel}</Button>
          <Button kind="primary" type="submit" disabled={!machineId()}>
            {t.bot.save}
          </Button>
        </footer>
      </form>
    </Dialog>
  );
}
