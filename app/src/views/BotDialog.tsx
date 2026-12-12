// Create or edit a bot.

import { createSignal, onSettled, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { byId } from "../lib/list";
import { EFFORTS, type Bot, type Cli, type Effort, type PermissionMode } from "../proto";
import { deleteBot, hub, listModels, PERMISSIONS, saveBot } from "../state/hub";
import { confirm } from "../state/ui";
import { t } from "../strings";
import { Combo } from "./pick";
import { Button, Dialog, Field, Icon, Segmented } from "./ui";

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

export function BotDialog(props: { bot: Bot | null; projectId: string; onClose: () => void }): JSX.Element {
  // The form starts from the bot as it is now and does not follow later
  // changes. A bot works on its project's machine.
  const start = untrack(() => {
    const bot = props.bot;
    const clis = byId(hub.machines, byId(hub.projects, props.projectId)?.machine_id)?.clis ?? [];
    return {
      id: bot?.id ?? null,
      projectId: props.projectId,
      name: bot?.name ?? "",
      clis: bot ? [bot.cli] : clis,
      cli: bot?.cli ?? clis[0] ?? ("claude" as Cli),
      model: bot?.model ?? "",
      effort: bot?.effort ?? ("auto" as const),
      // Unattended by default: a session should not stall on a prompt nobody sees.
      permission: bot?.permission ?? ("full" as PermissionMode),
      env: formatEnv(bot?.env ?? {}),
      modelsKnown: hub.provider.key_set,
    };
  });
  const editing = start.id !== null;

  const [name, setName] = createSignal(start.name);
  const [cli, setCli] = createSignal(start.cli);
  const [model, setModel] = createSignal(start.model);
  const [effort, setEffort] = createSignal<Effort | "auto">(start.effort);
  // The levels the CLI takes; none when it has no such setting.
  const efforts = () => EFFORTS[cli()];
  const [permission, setPermission] = createSignal(start.permission);
  const [env, setEnv] = createSignal(start.env);
  // Few bots need variables of their own: the field shows once asked for.
  const [envOpen, setEnvOpen] = createSignal(start.env !== "");
  const [models, setModels] = createSignal<string[]>([]);
  const [modelsProblem, setModelsProblem] = createSignal("");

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
      name: name().trim() || t.cli[cli()],
      project_id: start.projectId,
      cli: cli(),
      model: model().trim() || null,
      effort: efforts().find((level) => level === effort()) ?? null,
      permission: permission(),
      env: parseEnv(env()),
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
        <Field label={t.bot.cli} hint={editing ? t.bot.fixedHint : undefined}>
          <Segmented
            value={cli()}
            options={start.clis.map((value) => ({ value, label: t.cli[value] }))}
            onChange={setCli}
            disabled={editing}
          />
        </Field>
        <Field label={t.bot.name}>
          <input value={name()} placeholder={t.cli[cli()]} onInput={(event) => setName(event.currentTarget.value)} />
        </Field>
        <Field
          label={t.bot.model}
          hint={modelsProblem() || (models().length > 0 ? t.bot.modelsCaveat : t.bot.modelHint)}
        >
          <Combo value={model()} choices={models().map((id) => ({ value: id, label: id }))} onInput={setModel} mono />
        </Field>
        <Show when={efforts().length > 0}>
          <Field label={t.bot.effort} hint={t.bot.effortHint}>
            <Segmented
              value={effort()}
              options={(["auto", ...efforts()] as const).map((value) => ({ value, label: t.effort[value] }))}
              onChange={setEffort}
            />
          </Field>
        </Show>
        <Field label={t.bot.permission} hint={t.permission[permission()].hint}>
          <Segmented
            value={permission()}
            options={PERMISSIONS.map((value) => ({ value, label: t.permission[value].label }))}
            onChange={setPermission}
          />
        </Field>
        <Show
          when={envOpen()}
          fallback={
            <button type="button" class="more-fields" onClick={() => setEnvOpen(true)}>
              <Icon name="chevron" />
              {t.bot.env}
            </button>
          }
        >
          <Field label={t.bot.env} hint={t.bot.envHint}>
            <textarea
              rows="3"
              value={env()}
              onInput={(event) => setEnv(event.currentTarget.value)}
              autocapitalize="off"
              spellcheck={false}
            />
          </Field>
        </Show>
        <footer class="form-foot">
          <Show when={editing}>
            <Button kind="danger" onClick={remove}>
              {t.bot.delete}
            </Button>
          </Show>
          <span class="grow" />
          <Button onClick={props.onClose}>{t.common.cancel}</Button>
          <Button kind="primary" type="submit" disabled={start.clis.length === 0}>
            {t.bot.save}
          </Button>
        </footer>
      </form>
    </Dialog>
  );
}
