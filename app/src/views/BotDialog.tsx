// Create or edit a bot.

import { createSignal, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { byId } from "../lib/list";
import type { Bot, Cli } from "../proto";
import { deleteBot, hub, saveBot } from "../state/hub";
import { confirm } from "../state/ui";
import { t } from "../strings";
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

export function BotDialog(props: { bot: Bot | null; machineId: string; onClose: () => void }): JSX.Element {
  // The form starts from the bot as it is now and does not follow later
  // changes. A bot works on its project's machine.
  const start = untrack(() => {
    const bot = props.bot;
    const clis = byId(hub.machines, props.machineId)?.clis ?? [];
    return {
      id: bot?.id ?? null,
      machineId: props.machineId,
      name: bot?.name ?? "",
      clis: bot ? [bot.cli] : clis,
      cli: bot?.cli ?? clis[0] ?? ("claude" as Cli),
      auth: bot?.native_auth ? "native" : "provider",
      env: formatEnv(bot?.env ?? {}),
    };
  });
  const editing = start.id !== null;

  const [name, setName] = createSignal(start.name);
  const [cli, setCli] = createSignal(start.cli);
  const [auth, setAuth] = createSignal(start.auth);
  const [env, setEnv] = createSignal(start.env);
  // Few bots need variables of their own: the field shows once asked for.
  const [envOpen, setEnvOpen] = createSignal(start.env !== "");

  const submit = (event: SubmitEvent) => {
    event.preventDefault();
    saveBot({
      id: start.id,
      name: name().trim() || t.cli[cli()],
      machine_id: start.machineId,
      cli: cli(),
      native_auth: auth() === "native",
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
        <Field label={t.bot.auth} hint={auth() === "native" ? t.bot.nativeHint : t.bot.envHint}>
          <Segmented value={auth()} options={[
            { value: "provider", label: t.bot.provider }, { value: "native", label: t.bot.native },
          ]} onChange={setAuth} />
        </Field>
        <Field label={t.bot.name}>
          <input value={name()} placeholder={t.cli[cli()]} onInput={(event) => setName(event.currentTarget.value)} />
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
