// Start a session somewhere the bot's plain "new session" does not: in
// another directory, or in a git worktree of its own.

import { createSignal, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import type { Bot } from "../proto";
import { createSession } from "../state/hub";
import { select } from "../state/ui";
import { t } from "../strings";
import { Button, Dialog, Field, Segmented } from "./ui";

type Place = "worktree" | "dir";

const PLACES: Place[] = ["worktree", "dir"];

/** A branch name nobody has used: the user may keep it or type their own. */
function spareBranch(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(3));
  return `weft/${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

export function SessionDialog(props: { bot: Bot; onClose: () => void }): JSX.Element {
  // The form starts from the bot as it is now and does not follow it.
  const start = untrack(() => ({ botId: props.bot.id, cwd: props.bot.cwd }));
  const [cwd, setCwd] = createSignal(start.cwd);
  const [place, setPlace] = createSignal<Place>("worktree");
  const [branch, setBranch] = createSignal(spareBranch());
  const [creating, setCreating] = createSignal(false);
  const [problem, setProblem] = createSignal("");

  const submit = async (event: SubmitEvent) => {
    event.preventDefault();
    setCreating(true);
    setProblem("");
    try {
      const worktree = place() === "worktree" ? branch().trim() : null;
      select(await createSession(start.botId, { cwd: cwd().trim(), worktree }));
      props.onClose();
    } catch (error) {
      setProblem(t.session.failed((error as Error).message));
      setCreating(false);
    }
  };

  return (
    <Dialog title={t.session.title} onClose={props.onClose}>
      <form class="form" onSubmit={submit}>
        <Field label={t.session.cwd} hint={t.session.cwdHint}>
          <input
            class="mono"
            value={cwd()}
            onInput={(event) => setCwd(event.currentTarget.value)}
            autocapitalize="off"
            spellcheck={false}
            required
          />
        </Field>
        <Field label={t.session.place} hint={t.session.places[place()].hint}>
          <Segmented
            value={place()}
            options={PLACES.map((value) => ({
              value,
              label: t.session.places[value].label,
            }))}
            onChange={setPlace}
          />
        </Field>
        <Show when={place() === "worktree"}>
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
        </Show>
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
