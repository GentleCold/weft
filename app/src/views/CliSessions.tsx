// What a bot's CLI keeps on its machine by itself: the conversations begun
// in the project's directory from a terminal or by another program. One
// that is picked becomes a session of the bot that begins with a copy of
// it; the CLI's own conversation stays as it is.

import { createMemo, createSignal, For, Match, onSettled, Show, Switch, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { clockTime, reasonOf } from "../lib/format";
import { byId } from "../lib/list";
import { walk } from "../lib/walk";
import type { Bot, CliSession } from "../proto";
import { hub, importSession, targetOfMachine } from "../state/hub";
import { ask } from "../state/sessions";
import { select } from "../state/ui";
import { t } from "../strings";
import { Dialog, Icon, Marked } from "./ui";

export function CliSessions(props: { bot: Bot; onClose: () => void }): JSX.Element {
  const bot = untrack(() => props.bot);
  const [listed, setListed] = createSignal<{ sessions: CliSession[]; more: boolean } | null>(null);
  const [problem, setProblem] = createSignal("");
  const [text, setText] = createSignal("");
  /** The conversation that is being copied. */
  const [opening, setOpening] = createSignal("");
  let field!: HTMLInputElement;
  let rows!: HTMLDivElement;

  onSettled(() => {
    field.focus();
    const project = untrack(() => byId(hub.projects, bot.project_id));
    const target = project && untrack(() => targetOfMachine(project.machine_id));
    if (!project || !target) {
      setProblem(t.local.offline);
      return;
    }
    ask(target, { kind: "cli_sessions", bot_id: bot.id, cwd: project.cwd }, "cli_sessions")
      .then(setListed)
      .catch((error) => setProblem(reasonOf(error) === "offline" ? t.local.offline : reasonOf(error)));
  });

  const shown = createMemo(() => {
    const needle = text().trim().toLowerCase();
    return (listed()?.sessions ?? []).filter((each) => each.title.toLowerCase().includes(needle));
  });
  const open = async (session: CliSession) => {
    if (untrack(opening)) return;
    setOpening(session.id);
    setProblem("");
    try {
      select(await importSession(bot.id, session.id, session.title));
      props.onClose();
    } catch (error) {
      setProblem(t.local.failed(reasonOf(error)));
      setOpening("");
    }
  };

  return (
    <Dialog title={t.local.title(t.cli[bot.cli])} onClose={props.onClose}>
      <div class="search" onKeyDown={(event) => walk(event, field, rows)}>
        <label class="search-field">
          <Icon name="search" />
          <input
            ref={field}
            type="search"
            value={text()}
            placeholder={t.local.filter}
            aria-label={t.local.filter}
            spellcheck={false}
            autocomplete="off"
            onInput={(event) => setText(event.currentTarget.value)}
          />
        </label>
        <div class={{ "search-results": true, "local-list": true, busy: opening() !== "" }} ref={rows}>
          <p class="hint">{t.local.intro}</p>
          <Switch>
            <Match when={problem()}>
              <p class="hint problem">{problem()}</p>
            </Match>
            <Match when={!listed()}>
              <p class="hint">{t.local.loading}</p>
            </Match>
            <Match when={listed()?.sessions.length === 0}>
              <p class="hint">{t.local.none}</p>
            </Match>
            <Match when={shown().length === 0}>
              <p class="hint">{t.local.noMatch}</p>
            </Match>
          </Switch>
          <For each={shown()}>
            {(session) => (
              <button
                type="button"
                class={{ "found-row": true, opening: opening() === session.id }}
                title={session.title}
                onClick={() => open(session)}
              >
                <span class="found-text">
                  <Marked text={session.title} needle={text().trim()} />
                </span>
                <time class="muted">{opening() === session.id ? t.local.opening : clockTime(session.at)}</time>
              </button>
            )}
          </For>
          <Show when={listed()?.more && text().trim() === ""}>
            <p class="hint">{t.local.more}</p>
          </Show>
        </div>
      </div>
    </Dialog>
  );
}
