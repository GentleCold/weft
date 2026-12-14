// Search: what was written in the sessions of every machine, and the files
// of the project the user is in. A message found is gone to; a line found
// opens its file there.

import { createMemo, createSignal, For, Match, onSettled, Show, Switch, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { clockTime, reasonOf } from "../lib/format";
import { byId } from "../lib/list";
import { briefPath } from "../lib/paths";
import { walk } from "../lib/walk";
import type { LineHit, MessageHit, Session } from "../proto";
import { hub, projectOf, targetOfMachine } from "../state/hub";
import { ask, query } from "../state/sessions";
import { seek, select, selected, view } from "../state/ui";
import { t } from "../strings";
import { Avatar } from "./avatar";
import { FileIcon, PathLabel } from "./fileicon";
import { Dialog, Icon, Marked } from "./ui";

type Scope = "messages" | "code";

/** What a search found, with what was searched for. */
type Found =
  | { scope: "messages"; needle: string; sessions: { session: Session; hits: MessageHit[] }[]; more: boolean }
  | { scope: "code"; needle: string; files: string[]; lines: { path: string; hits: LineHit[] }[]; more: boolean };

/** Shorter than this finds too much to be of use. */
const SHORTEST = 2;
/** How long the typing has to rest before the machines are asked. */
const REST = 250;
/** How many sessions are listed for their titles alone. */
const TITLES = 6;

/** What was searched for last, and where: the search opens with it. */
const last = { text: "", scope: "messages" as Scope };

/** Asks every machine that is online; what a machine does not answer is left out. */
async function findMessages(needle: string): Promise<Found> {
  const asked = hub.machines
    .filter((machine) => machine.online)
    .map((machine) => targetOfMachine(machine.id))
    .filter((target) => !!target)
    .map((target) => ask(target, { kind: "search", text: needle }, "messages"));
  const answers = (await Promise.allSettled(asked)).flatMap((answer) =>
    answer.status === "fulfilled" ? [answer.value] : [],
  );
  if (asked.length > 0 && answers.length === 0) throw new Error(t.search.unreachable);
  const hits = answers.flatMap((answer) => answer.hits).sort((a, b) => b.at - a.at);
  // By session, the session of the newest message first.
  const sessions = new Map<string, { session: Session; hits: MessageHit[] }>();
  for (const hit of hits) {
    const session = byId(hub.sessions, hit.session_id);
    if (!session) continue;
    if (!sessions.has(session.id)) sessions.set(session.id, { session, hits: [] });
    sessions.get(session.id)!.hits.push(hit);
  }
  return { scope: "messages", needle, sessions: [...sessions.values()], more: answers.some((answer) => answer.more) };
}

async function findLines(sessionId: string, needle: string): Promise<Found> {
  const answer = await query(sessionId, { kind: "search", text: needle }, "lines");
  const lines = new Map<string, LineHit[]>();
  for (const hit of answer.lines) lines.set(hit.path, [...(lines.get(hit.path) ?? []), hit]);
  const byPath = [...lines].map(([path, hits]) => ({ path, hits }));
  return { scope: "code", needle, files: answer.files, lines: byPath, more: answer.more };
}

export function Search(props: { onClose: () => void }): JSX.Element {
  // The session the user was in when the search opened: its directory is
  // what "code" searches.
  const sessionId = untrack(selected);
  const session = () => byId(hub.sessions, sessionId ?? undefined);
  const [scope, setScope] = createSignal<Scope>(last.scope);
  const [text, setText] = createSignal(last.text);
  const [found, setFound] = createSignal<Found | null>(null);
  const [busy, setBusy] = createSignal(false);
  const [problem, setProblem] = createSignal("");
  let field!: HTMLInputElement;
  let results!: HTMLDivElement;
  let latest = 0;
  let timer = 0;

  /** Asks for `needle` in `where`; an answer to an older question is dropped. */
  const run = (needle: string, where: Scope) => {
    Object.assign(last, { text: needle, scope: where });
    const turn = ++latest;
    window.clearTimeout(timer);
    setProblem("");
    const target = where === "code" ? sessionId : "";
    if (needle.length < SHORTEST || target === null) {
      setFound(null);
      setBusy(false);
      return;
    }
    setBusy(true);
    (where === "code" ? findLines(target, needle) : findMessages(needle))
      .then((value) => turn === latest && setFound(value))
      .catch((error) => {
        if (turn !== latest) return;
        setFound(null);
        setProblem(reasonOf(error));
      })
      .finally(() => turn === latest && setBusy(false));
  };
  const typed = (value: string) => {
    setText(value);
    window.clearTimeout(timer);
    timer = window.setTimeout(() => run(value.trim(), untrack(scope)), REST);
  };
  const turnTo = (next: Scope) => {
    setScope(next);
    setFound(null);
    run(untrack(text).trim(), next);
    field.focus();
  };
  onSettled(() => {
    // What was searched for last is there again, ready to be typed over.
    field.select();
    run(last.text, last.scope);
    return () => window.clearTimeout(timer);
  });

  // The sessions whose titles hold it are known here, before any machine
  // answers. One whose messages hold it too is listed once, with them.
  const titled = createMemo(() => {
    const needle = text().trim().toLowerCase();
    if (scope() !== "messages" || needle.length < SHORTEST) return [];
    const now = found();
    const listed = now?.scope === "messages" ? now.sessions.map((group) => group.session.id) : [];
    return hub.sessions
      .filter((each) => each.title.toLowerCase().includes(needle) && !listed.includes(each.id))
      .sort((a, b) => b.updated_at - a.updated_at)
      .slice(0, TITLES);
  });
  const offline = () => hub.machines.filter((machine) => !machine.online).length;
  const nothing = () => {
    const now = found();
    if (!now || busy() || now.scope !== scope()) return false;
    if (now.scope === "messages") return now.sessions.length === 0 && titled().length === 0;
    return now.files.length === 0 && now.lines.length === 0;
  };

  const go = (id: string, itemId?: string) => {
    props.onClose();
    if (itemId) seek(id, itemId);
    else select(id);
  };
  const open = (path: string, line?: number) => {
    if (!sessionId) return;
    // The file shows in the viewer; the search opens again with what it found.
    props.onClose();
    view({ kind: "file", sessionId, path, line });
  };

  return (
    <Dialog title={t.search.title} onClose={props.onClose}>
      <div class="search" onKeyDown={(event) => walk(event, field, results)}>
        <label class="search-field">
          <Icon name="search" />
          <input
            ref={field}
            type="search"
            value={text()}
            placeholder={scope() === "messages" ? t.search.messagesHint : t.search.codeHint}
            aria-label={t.search.title}
            spellcheck={false}
            autocomplete="off"
            onInput={(event) => typed(event.currentTarget.value)}
          />
        </label>
        <div class="tabs search-scopes">
          <For each={["messages", "code"] as const}>
            {(each) => (
              <button
                type="button"
                class={{ on: scope() === each }}
                onClick={() => turnTo(each)}
              >
                {t.search.scopes[each]}
              </button>
            )}
          </For>
          <span class="grow" />
          <Show when={scope() === "code" && session()}>
            {(current) => (
              <span class="search-where muted" title={current().cwd}>
                {briefPath(current().cwd)}
              </span>
            )}
          </Show>
        </div>
        <div class={{ "search-results": true, busy: busy() }} ref={results}>
          <Show when={titled().length > 0}>
            <ul class="rows">
              <For each={titled()}>
                {(each) => (
                  <li>
                    <button type="button" class="row-line found-session" onClick={() => go(each.id)}>
                      <SessionName session={each} needle={text()} />
                    </button>
                  </li>
                )}
              </For>
            </ul>
          </Show>
          <Switch>
            <Match when={problem()}>
              <p class="hint problem">{problem()}</p>
            </Match>
            <Match when={scope() === "code" && !session()}>
              <p class="hint">{t.search.noSession}</p>
            </Match>
            <Match when={text().trim().length < SHORTEST}>
              <p class="hint">{scope() === "messages" ? t.search.messagesIntro : t.search.codeIntro}</p>
            </Match>
            <Match when={nothing()}>
              <p class="hint">{t.search.none}</p>
            </Match>
            <Match when={!found() && busy()}>
              <p class="hint">{t.search.looking}</p>
            </Match>
          </Switch>
          <Show when={found()} keyed>
            {(now) => (
              <Switch>
                <Match when={now.scope === "messages" && now} keyed>
                  {(messages) => (
                    <For each={messages.sessions}>
                      {(group) => (
                        <section class="found-group">
                          <button type="button" class="found-head" onClick={() => go(group.session.id)}>
                            <SessionName session={group.session} needle={messages.needle} />
                          </button>
                          <For each={group.hits}>
                            {(hit) => (
                              <button
                                type="button"
                                class="found-row"
                                onClick={() => go(hit.session_id, hit.item_id)}
                              >
                                <Show when={hit.user}>
                                  <span class="chip found-you">{t.search.you}</span>
                                </Show>
                                <span class="found-text">
                                  <Marked text={hit.excerpt} needle={messages.needle} />
                                </span>
                                <Show when={hit.at}>
                                  <time class="muted">{clockTime(hit.at)}</time>
                                </Show>
                              </button>
                            )}
                          </For>
                        </section>
                      )}
                    </For>
                  )}
                </Match>
                <Match when={now.scope === "code" && now} keyed>
                  {(code) => (
                    <>
                      <Show when={code.files.length > 0}>
                        <ul class="rows">
                          <For each={code.files}>
                            {(path) => (
                              <li>
                                <button type="button" class="row-line" title={path} onClick={() => open(path)}>
                                  <FileIcon path={path} />
                                  <PathLabel path={path} />
                                </button>
                              </li>
                            )}
                          </For>
                        </ul>
                      </Show>
                      <For each={code.lines}>
                        {(file) => (
                          <section class="found-group">
                            <button type="button" class="found-head" title={file.path} onClick={() => open(file.path)}>
                              <FileIcon path={file.path} />
                              <PathLabel path={file.path} />
                              <span class="muted found-count">{file.hits.length}</span>
                            </button>
                            <For each={file.hits}>
                              {(hit) => (
                                <button
                                  type="button"
                                  class="found-row found-line mono"
                                  onClick={() => open(hit.path, hit.line)}
                                >
                                  <span class="found-number muted">{hit.line}</span>
                                  <span class="found-text">
                                    <Marked text={hit.text} needle={code.needle} />
                                  </span>
                                </button>
                              )}
                            </For>
                          </section>
                        )}
                      </For>
                    </>
                  )}
                </Match>
              </Switch>
            )}
          </Show>
          <Show when={found()?.more}>
            <p class="hint">{t.search.more}</p>
          </Show>
          <Show when={scope() === "messages" && offline() > 0 && found()}>
            <p class="hint">{t.search.offline(offline())}</p>
          </Show>
        </div>
      </div>
    </Dialog>
  );
}

/** A session as a search lists it: whose it is, its title, where it lives. */
function SessionName(props: { session: Session; needle: string }): JSX.Element {
  const bot = () => byId(hub.bots, props.session.bot_id);
  return (
    <>
      <Show when={bot()}>{(current) => <Avatar index={current().avatar} size={20} />}</Show>
      <strong class="row-name">
        <Marked text={props.session.title || t.side.untitled} needle={props.needle} />
      </strong>
      <span class="muted row-note">
        {bot()?.name} · {projectOf(props.session)?.name}
      </span>
    </>
  );
}
