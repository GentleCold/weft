import { createMemo, createSignal, onCleanup, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { reasonOf } from "../lib/format";
import type { Bot, Project } from "../proto";
import { createSession, hub } from "../state/hub";
import { fold, isFolded, select, setDialog } from "../state/ui";
import { t } from "../strings";
import { Select } from "./pick";
import { Button, Dialog, Field } from "./ui";

export function SessionDialog(props: { bot?: Bot; project: Project; onClose: () => void }): JSX.Element {
  const [directory, setDirectory] = createSignal(untrack(() => props.project.id));
  const project = () => hub.projects.find((entry) => entry.id === directory()) ?? props.project;
  const bots = createMemo(() => hub.bots.filter((bot) => bot.machine_id === project().machine_id));
  const [botId, setBotId] = createSignal(untrack(() => props.bot?.id ?? bots()[0]?.id ?? ""));
  const chosen = () => bots().find((bot) => bot.id === botId());
  const [branch, setBranch] = createSignal("");
  const [creating, setCreating] = createSignal(false);
  const [problem, setProblem] = createSignal("");

  let closed = false;
  onCleanup(() => { closed = true; });

  const submit = async (event: SubmitEvent) => {
    event.preventDefault();
    if (creating()) return;
    const destination = project().id;
    const bot = botId();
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
        <Select value={directory()} disabled={creating()} label={t.panel.tabs.tree} find={t.panel.tabs.tree}
          options={hub.projects.map((entry) => ({ value: entry.id, label: entry.name,
            note: hub.machines.find((machine) => machine.id === entry.machine_id)?.name, icon: "folder" as const }))}
          onChange={(id) => {
            const machine = hub.projects.find((entry) => entry.id === id)?.machine_id;
            if (machine !== project().machine_id) {
              setBotId(hub.bots.find((entry) => entry.machine_id === machine)?.id ?? "");
            }
            setDirectory(id);
          }} />
        <code>{project().cwd}</code>
      </div>
      <Show when={chosen()} fallback={
        <div class="form"><p>{t.side.noBots}</p>
          <Button kind="primary" onClick={() => setDialog({ kind: "bot", bot: null, machineId: project().machine_id })}>
            {t.side.newBot}
          </Button>
        </div>
      }>{(bot) => (
      <form class="form" onSubmit={submit}>
        <Field label={t.session.bot}>
          <Select value={botId()} disabled={creating()} options={bots().map((entry) => ({
            value: entry.id, label: entry.name, note: t.cli[entry.cli],
          }))} onChange={setBotId} />
        </Field>
        <p class="form-note">{t.session.worktreeHint}</p>
        <Field label={t.session.branch} hint={t.session.branchHint}>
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
