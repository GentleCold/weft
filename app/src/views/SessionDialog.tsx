import { createMemo, createSignal, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { reasonOf } from "../lib/format";
import type { Bot, Project } from "../proto";
import { createSession, hub } from "../state/hub";
import { fold, isFolded, select, setDialog } from "../state/ui";
import { t } from "../strings";
import { Select } from "./pick";
import { Button, Dialog, Field } from "./ui";

export function SessionDialog(props: { bot?: Bot; project: Project; onClose: () => void }): JSX.Element {
  const project = untrack(() => props.project);
  const bots = createMemo(() => hub.bots.filter((bot) => bot.machine_id === project.machine_id));
  const [botId, setBotId] = createSignal(untrack(() => props.bot?.id ?? bots()[0]?.id ?? ""));
  const chosen = () => bots().find((bot) => bot.id === botId());
  const [branch, setBranch] = createSignal("");
  const [creating, setCreating] = createSignal(false);
  const [problem, setProblem] = createSignal("");

  const submit = async (event: SubmitEvent) => {
    event.preventDefault();
    setCreating(true);
    setProblem("");
    try {
      const id = await createSession(botId(), project.id, branch().trim() || null);
      const key = `${project.id}:${botId()}`;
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
      <Show when={chosen()} fallback={
        <div class="form"><p>{t.side.noBots}</p>
          <Button kind="primary" onClick={() => setDialog({ kind: "bot", bot: null, machineId: project.machine_id })}>
            {t.side.newBot}
          </Button>
        </div>
      }>{(bot) => (
      <form class="form" onSubmit={submit}>
        <code>{project.cwd}</code>
        <Field label={t.session.bot}>
          <Select value={botId()} options={bots().map((entry) => ({
            value: entry.id, label: entry.name, note: t.cli[entry.cli],
          }))} onChange={setBotId} />
        </Field>
        <p class="form-note">{t.session.worktreeHint}</p>
        <Field label={t.session.branch} hint={t.session.branchHint}>
          <input
            class="mono"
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
            <Button disabled={creating()} onClick={() => setDialog({ kind: "local", bot: bot(), project })}>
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
