import { createMemo, createSignal, onCleanup, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { reasonOf } from "../lib/format";
import type { Bot, Project } from "../proto";
import { canAddBot, createSession, hub } from "../state/hub";
import { fold, isFolded, select, setDialog } from "../state/ui";
import { t } from "../strings";
import { Select } from "./pick";
import { Button, Dialog, Field, Segmented } from "./ui";

export function SessionDialog(props: { bot?: Bot; project: Project; onClose: () => void }): JSX.Element {
  const project = () => props.project;
  const bots = createMemo(() => hub.bots.filter((bot) => bot.machine_id === project().machine_id));
  const [botId, setBotId] = createSignal(untrack(() => props.bot?.id ?? bots()[0]?.id ?? ""));
  const chosen = () => bots().find((bot) => bot.id === botId()) ?? bots()[0];
  const harnesses = createMemo(() => [...new Set(bots().map((bot) => bot.cli))]);
  const [branch, setBranch] = createSignal("");
  const [creating, setCreating] = createSignal(false);
  const [problem, setProblem] = createSignal("");

  let closed = false;
  onCleanup(() => { closed = true; });

  const submit = async (event: SubmitEvent) => {
    event.preventDefault();
    if (creating()) return;
    const destination = project().id;
    const bot = chosen()?.id;
    if (!bot) return;
    setCreating(true);
    setProblem("");
    try {
      const id = await createSession(bot, destination, branch().trim() || null);
      if (closed) return;
      const key = `${destination}:${bot}`;
      if (isFolded(destination)) fold(destination);
      if (isFolded(key)) fold(key);
      select(id);
      props.onClose();
    } catch (error) {
      setProblem(t.session.failed(reasonOf(error)));
      setCreating(false);
    }
  };

  return (
    <Dialog title={t.session.title} onClose={props.onClose}>
      <div class="form session-directory">
        <strong>{project().name}</strong>
        <code>{project().cwd}</code>
      </div>
      <Show when={chosen()} fallback={
        <div class="form"><p>{t.side.noBots}</p>
          <Button disabled={!canAddBot(project().machine_id)} kind="primary" onClick={() => setDialog({ kind: "bot", bot: null, machineId: project().machine_id })}>
            {t.side.newBot}
          </Button>
        </div>
      }>{(bot) => (
      <form class="form" onSubmit={submit}>
        <Field label={t.bot.cli}>
          <Segmented value={bot().cli} disabled={creating()}
            options={harnesses().map((value) => ({ value, label: t.cli[value] }))}
            onChange={(cli) => setBotId(bots().find((entry) => entry.cli === cli)!.id)} />
        </Field>
        <Field label={t.session.bot}>
          <Select value={bot().id} disabled={creating()} options={bots().filter((one) => one.cli === bot().cli).map((entry) => ({
            value: entry.id, label: entry.name, note: entry.model ?? t.chat.cliModel,
          }))} onChange={setBotId} />
        </Field>
        <Field label={t.session.branch} hint={hub.provider.local_profiles ? t.session.branchHint : t.session.legacyBranchHint}>
          <input
            class="mono"
            disabled={creating()}
            value={branch()}
            onInput={(event) => setBranch(event.currentTarget.value)}
            autocapitalize="off"
            spellcheck={false}
          />
        </Field>
        <Show when={problem()}>
          <p class="problem">{problem()}</p>
        </Show>
        <footer class="form-foot">
            <Button disabled={creating()} onClick={() => setDialog({ kind: "local", bot: bot(), project: project() })}>
              {t.local.open}
            </Button>
          <span class="grow" />
          <Button onClick={props.onClose}>{t.common.cancel}</Button>
          <Button kind="primary" type="submit" disabled={creating()}>
            {creating() ? t.session.creating : t.session.create}
          </Button>
        </footer>
      </form>
      )}</Show>
    </Dialog>
  );
}
