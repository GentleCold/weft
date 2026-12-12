// Start a session in a git worktree of its own.

import { createSignal, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { hex } from "../lib/bytes";
import { reasonOf } from "../lib/format";
import type { Bot } from "../proto";
import { createSession } from "../state/hub";
import { select } from "../state/ui";
import { t } from "../strings";
import { Button, Dialog, Field } from "./ui";

/** A branch name nobody has used: the user may keep it or type their own. */
function spareBranch(): string {
  return `weft/${hex(crypto.getRandomValues(new Uint8Array(3)))}`;
}

export function SessionDialog(props: { bot: Bot; onClose: () => void }): JSX.Element {
  const botId = untrack(() => props.bot.id);
  const [branch, setBranch] = createSignal(spareBranch());
  const [creating, setCreating] = createSignal(false);
  const [problem, setProblem] = createSignal("");

  const submit = async (event: SubmitEvent) => {
    event.preventDefault();
    setCreating(true);
    setProblem("");
    try {
      select(await createSession(botId, branch().trim()));
      props.onClose();
    } catch (error) {
      setProblem(t.session.failed(reasonOf(error)));
      setCreating(false);
    }
  };

  return (
    <Dialog title={t.session.title} onClose={props.onClose}>
      <form class="form" onSubmit={submit}>
        <p class="form-note">{t.session.worktreeHint}</p>
        <Field label={t.session.branch} hint={t.session.branchHint}>
          <input
            class="mono"
            value={branch()}
            onInput={(event) => setBranch(event.currentTarget.value)}
            autocapitalize="off"
            spellcheck={false}
            required
          />
        </Field>
        <Show when={problem()}>
          <p class="problem">{problem()}</p>
        </Show>
        <footer class="form-foot">
          <span class="grow" />
          <Button onClick={props.onClose}>{t.common.cancel}</Button>
          <Button kind="primary" type="submit" disabled={creating()}>
            {creating() ? t.session.creating : t.session.create}
          </Button>
        </footer>
      </form>
    </Dialog>
  );
}
