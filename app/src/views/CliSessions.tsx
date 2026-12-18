// Native conversations are independent from the thread index. Import
// always creates a separate continuation and leaves the source intact.

import { createEffect, createMemo, createSignal, For, Match, onCleanup, onSettled, Show, Switch, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { clockTime, reasonOf } from "../lib/format";
import { walk } from "../lib/walk";
import type { Preset, CliSession, Project, ThreadSelection } from "../proto";
import { importSession, targetOfMachine } from "../state/hub";
import { ask } from "../state/sessions";
import { fromPane, select } from "../state/ui";
import { t } from "../strings";
import { Dialog, Icon, Marked } from "./ui";

export function CliSessions(props: { preset: Preset; choice?: ThreadSelection; project: Project; onClose: () => void }): JSX.Element {
  const preset = untrack(() => props.preset);
  const [listed, setListed] = createSignal<{ sessions: CliSession[]; more: boolean } | null>(null);
  const [problem, setProblem] = createSignal("");
  const [text, setText] = createSignal("");
  /** The conversation that is being copied. */
  const [opening, setOpening] = createSignal("");
  let field!: HTMLInputElement;
  let rows!: HTMLDivElement;

  onSettled(() => field.focus());
  let revision = 0;
  let closed = false;
  onCleanup(() => { closed = true; revision++; });
  createEffect(() => text().trim(), (needle) => {
    const current = ++revision;
    const project = untrack(() => props.project);
    const target = untrack(() => targetOfMachine(project.machine_id));
    if (!target) return void setProblem(t.local.offline);
    setProblem("");
    setListed(null);
    const timer = window.setTimeout(() => {
      ask(target, { kind: "cli_sessions", preset_id: preset.id, cwd: project.cwd, text: needle }, "cli_sessions")
        .then((reply) => { if (revision === current) setListed(reply); })
        .catch((error) => {
          if (revision === current) setProblem(reasonOf(error) === "offline" ? t.local.offline : reasonOf(error));
        });
    }, needle ? 250 : 0);
    return () => window.clearTimeout(timer);
  });
  const folders = createMemo(() => {
    const grouped = new Map<string, CliSession[]>();
    for (const session of listed()?.sessions ?? []) {
      const cwd = session.cwd;
      const group = grouped.get(cwd);
      if (group) group.push(session);
      else grouped.set(cwd, [session]);
    }
    const entries = [...grouped.entries()];
    return entries.sort(([a], [b]) => Number(b === props.project.cwd) - Number(a === props.project.cwd));
  });
  const open = async (session: CliSession) => {
    if (untrack(opening)) return;
    setOpening(session.id);
    setProblem("");
    const current = fromPane();
    try {
      const id = await importSession(props.project.id, session.id, props.choice ?? {
        preset_id: preset.id, model: null, effort: preset.last_effort ?? null,
      });
      if (closed) return;
      if (current()) select(id);
      props.onClose();
    } catch (error) {
      setProblem(t.local.failed(reasonOf(error)));
      setOpening("");
    }
  };

  return (
    <Dialog title={t.local.title(t.cli[preset.cli])} onClose={props.onClose}>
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
          </Switch>
          <For each={folders()}>{([directory, sessions]) => (
            <section class="native-folder">
              <h4 title={directory}>
                <Icon name="folder" />
                <code><Marked text={directory || t.local.unknown} needle={text().trim()} /></code>
                <span>{sessions.length}</span>
              </h4>
              <For each={sessions}>{(session) => (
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
              )}</For>
            </section>
          )}</For>
          <Show when={listed()?.more && text().trim() === ""}>
            <p class="hint">{t.local.more}</p>
          </Show>
        </div>
      </div>
    </Dialog>
  );
}
