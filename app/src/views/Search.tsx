// Search: what was written in the sessions of every machine, and the files
// of the project the user is in. A message found is gone to; a line found
// opens its file there.

import { createEffect, createMemo, createSignal, flush, For, Match, onSettled, Show, Switch, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { threadPage } from "../lib/find";
import { clockTime, reasonOf } from "../lib/format";
import { byId } from "../lib/list";
import { briefPath } from "../lib/paths";
import { walk } from "../lib/walk";
import type { LineHit, MessageHit, Session } from "../proto";
import { hub, projectOf, targetOfMachine, sessionOf } from "../state/hub";
import { ask, query, reachable } from "../state/sessions";
import { seek, select, selected, view } from "../state/ui";
import { t } from "../strings";
import { FileIcon, PathLabel } from "./fileicon";
import { Dialog, Icon, Marked } from "./ui";

type Scope = "messages" | "code";

/** What a search found, with what was searched for. */
type Found =
  | { scope: "messages"; needle: string; sessions: { session: Session; hits: MessageHit[] }[]; more: boolean; before?: number; failed: number; offline: number }
  | { scope: "code"; needle: string; files: string[]; lines: { path: string; hits: LineHit[] }[]; more: boolean };

function asScope<S extends Scope>(value: Found, scope: S) {
  return value.scope === scope ? value as Extract<Found, { scope: S }> : undefined;
}

/** Shorter than this finds too much to be of use. */
const longEnough = (text: string) => [...text.trim()].length >= 2;
/** How long the typing has to rest before the machines are asked. */
const REST = 250;
/** How many sessions are listed for their titles alone. */
const TITLES = 6;

/** What was searched for last, and where: the search opens with it. */
const globalSearch = { text: "", scope: "messages" as Scope };

/** Publish each machine independently. Keep keyboard focus on existing
 * rows when a slower machine contributes newer hits above them. */
async function findMessages(needle: string, signal: AbortSignal, show: (value: Found) => void) {
  const machines = hub.machines.filter((machine) => machine.online);
  const offline = hub.machines.length - machines.length;
  const targets = machines.map((machine) => targetOfMachine(machine.id)).filter((target) => !!target);
  const sessions = new Map<string, { session: Session; hits: MessageHit[] }>();
  let answered = 0;
  let more = false;
  const publish = (failed = 0) => {
    const ordered = [...sessions.values()].sort((a, b) => b.hits[0].at - a.hits[0].at);
    show({ scope: "messages", needle, sessions: ordered, more, failed, offline });
  };
  if (!machines.length) return publish();
  await Promise.allSettled(targets.map(async (target) => {
    const result = await ask(target, { kind: "search", text: needle }, "messages", signal);
    if (signal.aborted) return;
    answered++;
    more ||= result.more;
    for (const hit of result.hits.sort((a, b) => b.at - a.at)) {
      const session = sessionOf(hit.session_id);
      if (!session || byId(hub.presets, session.preset_id)?.machine_id !== target.machineId) continue;
      if (!sessions.has(session.id)) sessions.set(session.id, { session, hits: [] });
      sessions.get(session.id)!.hits.push(hit);
    }
    publish();
  }));
  if (signal.aborted) return;
  if (!answered) throw new Error(t.search.unreachable);
  if (answered < machines.length) publish(machines.length - answered);
}

async function findLines(sessionId: string, needle: string, signal: AbortSignal): Promise<Found> {
  const answer = await query(sessionId, { kind: "search", text: needle }, "lines", signal);
  const lines = new Map<string, LineHit[]>();
  for (const hit of answer.lines) lines.set(hit.path, [...(lines.get(hit.path) ?? []), hit]);
  const byPath = [...lines].map(([path, hits]) => ({ path, hits }));
  return { scope: "code", needle, files: answer.files, lines: byPath, more: answer.more };
}

export function Search(props: { onClose: () => void; sessionId?: string }): JSX.Element {
  const thread = untrack(() => props.sessionId);
  const title = thread ? t.search.thread : t.search.title;
  // Never reuse a private thread query when the next search spans machines.
  const last = thread ? { text: "", scope: "messages" as Scope } : globalSearch;
  // The session the user was in when the search opened: its directory is
  // what "code" searches.
  const sessionId = thread ?? untrack(selected);
  const session = () => sessionOf(sessionId);
  const [scope, setScope] = createSignal<Scope>(last.scope);
  const [text, setText] = createSignal(last.text);
  const [found, setFound] = createSignal<Found | null>(null);
  const [busy, setBusy] = createSignal(false);
  const [problem, setProblem] = createSignal("");
  let field!: HTMLInputElement;
  let results!: HTMLDivElement;
  let current: AbortController | undefined;
  let timer = 0;
  const cancel = () => {
    window.clearTimeout(timer);
    current?.abort();
  };
  const findThread = async (id: string, needle: string, signal: AbortSignal, before?: number): Promise<Found> => {
    const session = sessionOf(id);
    if (!session) throw new Error(t.search.noSession);
    const previous = before === undefined ? null : found();
    const { messages } = await query(id, {
      kind: "read_thread", read: { search: needle, limit: 32, before },
    }, "passages", signal);
    const page = threadPage(id, messages);
    const hits = previous?.scope === "messages" ? previous.sessions[0].hits.concat(page.hits) : page.hits;
    return { scope: "messages", needle, sessions: hits.length ? [{ session, hits }] : [],
      before: page.before, more: false, failed: 0, offline: 0 };
  };
  const run = (needle: string, where: Scope, before?: number) => {
    cancel();
    Object.assign(last, { text: needle, scope: where });
    setProblem("");
    const target = where === "code" ? sessionId : "";
    if (!longEnough(needle) || target === null) {
      setFound(null);
      setBusy(false);
      return;
    }
    const { signal } = current = new AbortController();
    setBusy(true);
    const show = (value: Found) => {
      if (signal.aborted) return;
      const more = before !== undefined && results.querySelector<HTMLButtonElement>(".older-matches:focus");
      const start = more && results.querySelectorAll(".found-row").length;
      setFound(value);
      if (more && start) requestAnimationFrame(() => {
        if (signal.aborted || document.activeElement !== more && document.activeElement !== document.body) return;
        const buttons = results.querySelectorAll<HTMLButtonElement>(".found-row");
        (buttons[start] ?? buttons[start - 1] ?? field).focus();
      });
    };
    const search = thread ? findThread(thread, needle, signal, before).then(show) :
      where === "code" ? findLines(target, needle, signal).then(show) : findMessages(needle, signal, show);
    void search.catch((error) => {
      if (!signal.aborted) setProblem(reasonOf(error));
    }).finally(() => { if (!signal.aborted) setBusy(false); });
  };
  const typed = (value: string) => {
    cancel();
    setText(value);
    setFound(null);
    setProblem("");
    setBusy(longEnough(value));
    if (longEnough(value)) {
      timer = window.setTimeout(() => run(value.trim(), untrack(scope)), REST);
    }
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
    return cancel;
  });

  // The sessions whose titles hold it are known here, before any machine
  // answers. One whose messages hold it too is listed once, with them.
  const titled = createMemo(() => {
    const needle = text().trim().toLowerCase();
    if (thread || scope() !== "messages" || !longEnough(needle)) return [];
    const now = found();
    const listed = new Set(now?.scope === "messages" ? now.sessions.map((group) => group.session.id) : []);
    return hub.sessions
      .filter((each) => each.title.toLowerCase().includes(needle) && !listed.has(each.id))
      .sort((a, b) => b.updated_at - a.updated_at)
      .slice(0, TITLES);
  });
  const failed = () => {
    const result = found();
    return result?.scope === "messages" ? result.failed : 0;
  };
  const offline = () => {
    const result = found();
    return result?.scope === "messages" ? result.offline : 0;
  };
  // Keep each result's coverage until a new search includes returning machines.
  const online = () => thread ? reachable(thread) : hub.machines.filter((m) => m.online).map((m) => m.id).sort().join(",");
  let searched = untrack(online);
  createEffect(online, (available) => {
    if (searched === available) return;
    searched = available;
    // A reconnect must not replace older pages the reader has loaded.
    if (thread && (!available || untrack(found))) return;
    const needle = untrack(text).trim();
    if (untrack(scope) === "messages" && needle === last.text && longEnough(needle)) run(needle, "messages");
  });
  const nothing = () => {
    const now = found();
    if (!now || busy() || now.scope !== scope()) return false;
    if (now.scope === "messages") return !now.failed && !offline() && !now.sessions.length && !titled().length;
    return now.files.length === 0 && now.lines.length === 0;
  };

  // Restore the opener's focus before navigation chooses the next find scope.
  const leave = () => {
    props.onClose();
    flush();
  };
  const go = (id: string, itemId?: string) => {
    leave();
    if (itemId) seek(id, itemId);
    else select(id);
  };
  const open = (path: string, line?: number) => {
    if (!sessionId) return;
    leave();
    view({ kind: "file", sessionId, path, line });
  };

  return (
    <Dialog title={title} onClose={props.onClose}>
      <div class="search" onKeyDown={(event) => {
        if (!event.isComposing && event.keyCode !== 229 && field.value === text()) walk(event, field, results);
      }}>
        <label class="search-field">
          <Icon name="search" />
          <input
            ref={field}
            type="search"
            value={text()}
            placeholder={thread ? title : scope() === "messages" ? t.search.messagesHint : t.search.codeHint}
            aria-label={title}
            spellcheck={false}
            autocomplete="off"
            onInput={(event) => typed(event.currentTarget.value)}
          />
        </label>
        <Show when={!thread}>
          <div class="tabs search-scopes">
            <For each={["messages", "code"] as const}>
              {(each) => (
                <button
                  type="button"
                  class={{ on: scope() === each }}
                  aria-pressed={scope() === each ? "true" : "false"}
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
        </Show>
        <div class="search-results" aria-busy={busy() ? "true" : "false"} ref={results}>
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
            <Match when={!longEnough(text())}>
              <p class="hint">{thread ? t.search.threadIntro : scope() === "messages" ? t.search.messagesIntro : t.search.codeIntro}</p>
            </Match>
            <Match when={nothing()}>
              <p class="hint">{t.search.none}</p>
            </Match>
            <Match when={!found() && busy()}>
              <p class="hint">{t.search.looking}</p>
            </Match>
          </Switch>
          <Show when={failed()}>
            {(count) => <p class="hint problem" role="status">{t.search.partial(count())}</p>}
          </Show>
          <Show when={found()}>
            {(now) => (
              <Switch>
                <Match when={asScope(now(), "messages")}>
                  {(messages) => (
                    <>
                      <For each={messages().sessions} keyed={(group) => group.session.id}>
                        {(group) => (
                          <section class="found-group">
                            <Show when={!thread}>
                              <button type="button" class="found-head" onClick={() => go(group().session.id)}>
                                <SessionName session={group().session} needle={messages().needle} />
                              </button>
                            </Show>
                            <For each={group().hits}>
                              {(hit) => (
                                <button
                                  type="button"
                                  class="found-row"
                                  onClick={() => go(hit.session_id, hit.item_id)}
                                >
                                  <Show when={hit.user || hit.source}>
                                    <span class="chip found-you">
                                      {hit.source ? t.thread.from + " " + (sessionOf(hit.source)?.title || t.side.untitled) : t.search.you}
                                    </span>
                                  </Show>
                                  <span class="found-text">
                                    <Marked text={hit.excerpt} needle={messages().needle} />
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
                      <Show when={messages().before}>{(before) =>
                        <button class="row-line older-matches" type="button" aria-disabled={busy() ? "true" : undefined}
                          onClick={() => { if (!busy()) run(messages().needle, "messages", before()); }}>
                          {busy() ? t.search.looking : t.search.older}
                        </button>
                      }</Show>
                    </>
                  )}
                </Match>
                <Match when={asScope(now(), "code")} keyed>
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
  const preset = () => byId(hub.presets, props.session.preset_id);
  return (
    <>
      <strong class="row-name">
        <Marked text={props.session.title || t.side.untitled} needle={props.needle} />
      </strong>
      <span class="muted row-note">
        {preset() && t.cli[preset()!.cli]} · {projectOf(props.session)?.name}
      </span>
    </>
  );
}
