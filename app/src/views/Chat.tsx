// A pane: one session, its items, live, and the composer under them. Panes
// stand side by side; the user is in one of them.

import { createEffect, createMemo, createSignal, For, Match, onSettled, Show, Switch, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { changesByTurn, visibleEdits } from "../lib/changes";
import { touch } from "../lib/device";
import { branchLabel, clockTime, compactNumber, reasonOf, spanText } from "../lib/format";
import type { LinkStatus } from "../lib/link";
import { byId } from "../lib/list";
import { createLoad } from "../lib/load";
import { briefPath } from "../lib/paths";
import { insideCalls, type Run, stepRuns } from "../lib/steps";
import type { Session, TurnStats } from "../proto";
import { outbox } from "../state/outbox";
import { attach, pendingOf } from "../state/attachments";
import { confirmAccess, forkSession, hub, machineOf, markRead, renameSession, setSession, targetOf } from "../state/hub";
import { content, query, rewind, syncSession, unwatch, type ViewItem, watch } from "../state/sessions";
import {
  canSplit,
  narrow,
  closePane,
  confirm,
  focusPane,
  looking,
  paneCount,
  panel,
  select,
  selected,
  setPane,
  setDialog,
  setSought,
  showPanel,
  shown,
  sought,
  split,
  stacked,
  stackPanes,
} from "../state/ui";
import { t } from "../strings";
import { Avatar } from "./avatar";
import { Composer } from "./Composer";
import { ItemView, StepsHead, TurnChanges } from "./items";
import { createPage } from "./page";
import { useWorkingCopy } from "./workingCopy";
import { removeSession } from "./session";
import { TurnRail } from "./TurnRail";
import { Button, CopyMessage, Icon, IconButton, Menu, StateMark, BusyDots, Weave } from "./ui";

/** The button that shows and shuts the panel. The panel is about the pane
 *  the user is in, whichever pane's bar the button stands in: pressing it
 *  does not move the user there. */
function PanelToggle(): JSX.Element {
  return (
    <span class="panel-toggle">
      <IconButton
        icon="panel"
        label={t.panel.title}
        on={!!panel()}
        onClick={() => showPanel(panel() && !narrow() ? null : "tree")}
      />
    </span>
  );
}

/** Whether an event came from the panel's button, which is not the pane's. */
const fromToggle = (event: Event) => !!(event.target as Element).closest?.(".panel-toggle");

/** A pane and the session it shows, or none while it waits for one to be
 *  picked. A pane shows the same session for its whole life. `share` is its
 *  part of the room the panes on screen have. */
export function Chat(props: { session: string | null; share: number }): JSX.Element {
  const id = untrack(() => props.session);
  const session = createMemo(() => byId(hub.sessions, id ?? undefined));
  const focused = () => selected() === id;
  // The panel's button stands at the end of the last bar on screen.
  const last = () => shown().at(-1) === id;
  let root!: HTMLElement;
  // Files dragged over a session are dropped into its next message.
  const [dropping, setDropping] = createSignal(false);
  const carried = (event: DragEvent) => (id && event.dataTransfer?.types.includes("Files") ? id : null);
  const onDragOver = (event: DragEvent) => {
    if (!carried(event)) return;
    event.preventDefault();
    setDropping(true);
  };
  const onDrop = (event: DragEvent) => {
    const into = carried(event);
    if (!into) return;
    event.preventDefault();
    setDropping(false);
    const scope = root.querySelector<HTMLElement>("[data-upload-scope]")?.dataset.uploadScope;
    attach(scope ?? into, event.dataTransfer?.files, into);
  };
  // The keyboard follows the user into the pane.
  createEffect(focused, (now) => {
    if (!now || touch || root.contains(document.activeElement)) return;
    root.querySelector<HTMLElement>(".composer-box:not([hidden]) .cm-content")?.focus();
  });
  return (
    <main
      ref={root}
      class={{ chat: true, focused: focused(), dropping: dropping() }}
      style={{ "flex-grow": props.share }}
      onDragOver={onDragOver}
      onDragLeave={(event) => root.contains(event.relatedTarget as Node | null) || setDropping(false)}
      onDrop={onDrop}
      onPointerDown={(event) => fromToggle(event) || focusPane(id)}
      onFocusIn={(event) => fromToggle(event) || focusPane(id)}
    >
      <Show
        when={session()}
        fallback={
          <>
            {/* Beside other panes, a pane that waits has a bar like theirs. */}
            <Show when={paneCount() > 1}>
              <header class="chat-head">
                <div class="chat-title">
                  <strong>{t.chat.newPane}</strong>
                </div>
                <IconButton icon="close" label={t.chat.closePane} onClick={() => closePane(id)} />
                <Show when={last() && selected()}>
                  <PanelToggle />
                </Show>
              </header>
            </Show>
            <div class="chat-empty">
              <Weave />
              <strong>Weft</strong>
              <Show when={hub.loaded} fallback={<p>{t.link.connecting}</p>}>
                <p>{hub.machines.length ? t.chat.empty : t.chat.firstSteps}</p>
                <div class="start-actions">
                  <Show when={hub.machines.length} fallback={
                    <Button kind="primary" onClick={() => setDialog({ kind: "settings" })}>{t.side.settings}</Button>
                  }>
                    <Button kind="primary" onClick={() => {
                      const project = hub.projects.find((item) => byId(hub.machines, item.machine_id)?.online) ?? hub.projects[0];
                      setDialog(project ? { kind: "session", project } : { kind: "project", project: null });
                    }}><Icon name="plus" />{hub.projects.length ? t.side.newSession : t.side.newProject}</Button>
                    <Button onClick={() => setDialog({ kind: "search" })}><Icon name="search" />{t.search.open}</Button>
                  </Show>
                </div>
                <Show when={narrow()}><Button onClick={() => setPane("list")}>{t.side.home}</Button></Show>
              </Show>
            </div>
          </>
        }
      >
        {(current) => <SessionPane session={current()} focused={focused()} last={last()} />}
      </Show>
    </main>
  );
}

/** The session of a pane. `last` says the pane is the last one on screen. */
function TurnFacts(props: { stats: TurnStats }): JSX.Element {
  const usage = () => props.stats.usage;
  return (
    <span class="foot-facts" title={usage() ? t.chat.usageHint(usage()!.input, usage()!.cached, usage()!.output) : ""}>
      <Show when={props.stats.elapsed_ms > 0}>
        <span>{t.chat.took(spanText(props.stats.elapsed_ms))}</span>
      </Show>
      <Show when={usage()}>{(used) => (
        <>
          <Show when={used().input}><span>{t.chat.context(compactNumber(used().input))}</span></Show>
          <Show when={used().input && used().cached}>
            <span>{t.chat.cached(Math.round(100 * used().cached / used().input))}</span>
          </Show>
          <Show when={used().output}><span>{t.chat.written(compactNumber(used().output))}</span></Show>
        </>
      )}</Show>
    </span>
  );
}

function SessionPane(props: { session: Session; focused: boolean; last: boolean }): JSX.Element {
  const id = untrack(() => props.session.id);
  const bot = createMemo(() => byId(hub.bots, props.session.bot_id));
  const machine = createMemo(() => machineOf(bot()));
  const view = () => content.views[id];
  const daemon = (): LinkStatus => (machine() && content.daemons[machine()!.id]) || "connecting";
  const syncing = () => machine()?.online && daemon() === "online" && view()?.syncing;

  // Follow the session to the machine it lives on.
  const target = createMemo(() => targetOf(id), {
    equals: (a, b) => a === b || (!a?.valid && !b?.valid && a?.machineId === b?.machineId),
  });
  createEffect(() => ({ where: target(), blocked: props.session.needs_access !== false }), ({ where, blocked }) => {
    if (!where) return;
    watch(id, where, blocked);
    return () => unwatch(id);
  });

  // Looking at a session reads it, on every device. It takes someone at
  // this device to look.
  createEffect(
    () => props.session.unread && looking(id),
    (unread) => {
      if (unread) markRead(id);
    },
  );

  const page = createPage(id);
  let list!: HTMLDivElement;
  // Opening a step is reading it: the view stays on it instead of following
  // the bottom, and says where it stands once the step has unfolded.
  const onClick = (event: MouseEvent) => {
    if (!(event.target as Element).closest(".fold-head, .steps-head")) return;
    page.hold();
    requestAnimationFrame(() => requestAnimationFrame(page.onScroll));
  };
  // The turn of the bot whose time a finger asked for, by the item it
  // begins with. A pointer asks by pointing, which the style sheet sees.
  const [timed, setTimed] = createSignal<number>();
  const onTap = (event: PointerEvent) => {
    if (event.pointerType === "mouse") return;
    // What was tapped belongs to the speaker above it.
    let part = (event.target as Element).closest<HTMLElement>(".chat-column > *");
    while (part && !part.matches(".speaker")) {
      part = part.matches('[data-kind="user"]') ? null : (part.previousElementSibling as HTMLElement | null);
    }
    const ord = part?.dataset.ord ? Number(part.dataset.ord) : undefined;
    setTimed((was) => (was === ord ? undefined : ord));
  };
  onSettled(() => page.watch(list));

  // A message the user asked for, once the session is here: brought to the
  // upper part of the list and marked for a moment.
  createEffect(
    () => (sought()?.sessionId === id && view()?.loaded ? sought()!.itemId : null),
    (itemId) => {
      if (!itemId) return;
      const frame = requestAnimationFrame(() => {
        setSought(null);
        page.bring(itemId, (found) => {
          const top = found.getBoundingClientRect().top - list.getBoundingClientRect().top;
          list.scrollTop += top - list.clientHeight * 0.2;
          found.classList.add("sought");
          window.setTimeout(() => found.classList.remove("sought"), 2200);
        });
      });
      return () => cancelAnimationFrame(frame);
    },
  );

  const busy = () => view()?.state === "running" || view()?.state === "needs_input";
  // Query once per visible set of paths, never per item or streamed token.
  const paths = createMemo(() => Array.from(new Set(page.shown().flatMap(({ body }) =>
    body.kind === "tool" ? body.diffs.map((file) => file.path) : []))));
  const key = createMemo(() => JSON.stringify(paths()));
  const hasEdits = createMemo(() => paths().length > 0);
  const edits = createLoad(async () => {
    const files = paths();
    const allowed = new Set<string>();
    for (let from = 0; from < files.length; from += 2000) {
      const result = await query(id, { kind: "untracked", paths: files.slice(from, from + 2000) }, "untracked");
      for (const path of result.paths) allowed.add(path);
    }
    page.preserve();
    return allowed;
  });
  useWorkingCopy(id, edits, { active: hasEdits, history: true, key });
  const visible = createMemo(() => paths().length ? visibleEdits(page.shown(), edits.data() ?? new Set()) : page.shown());
  const changes = createMemo(() => changesByTurn(visible(), !busy() || !page.attached()));
  /** Whether the item at `ord` opens the agent's side of a turn. */
  const leads = (ord: number) => {
    const items = view()?.items ?? [];
    return items[ord]?.body.kind !== "user" && (ord === 0 || items[ord - 1]?.body.kind === "user");
  };

  // A run of steps reads as one line once the agent has moved on; the run
  // it is still adding to shows its steps. A click on the line overrides
  // either, kept by the id of the run's first item.
  const runs = createMemo(() => stepRuns(visible()));
  const replies = createMemo(() => {
    const byReply = new Map<number, TurnStats | undefined>();
    let turn: TurnStats | undefined;
    for (const item of page.shown()) {
      if (item.parent) continue;
      if (item.body.kind === "user") turn = item.body.stats;
      if (item.body.kind === "agent" && item.body.done) byReply.set(item.ord, turn);
    }
    return byReply;
  });
  // What sub-agents said and did, shown inside the calls that started them.
  const inside = createMemo(() => insideCalls(visible()));
  const madeIn = (id: string) => inside().get(id);
  /** The position of the last item in the line of the conversation. */
  const lastOwn = createMemo(() => {
    const items = view()?.items ?? [];
    let at = items.length - 1;
    while (at >= 0 && items[at].parent) at--;
    return at;
  });
  const [toggled, setToggled] = createSignal<Record<string, boolean>>({});
  const runKey = (run: Run) => view()?.items[run.start]?.id ?? "";
  const runOpen = (run: Run) => toggled()[runKey(run)] ?? (view()?.state === "running" && run.end === lastOwn());
  /** The run that reads as one line and starts at `ord`. A lone step shows as itself. */
  const runFrom = (ord: number) => {
    const run = runs().get(ord);
    return run && run.start === ord && run.end > ord ? run : undefined;
  };
  const folded = (ord: number) => {
    const run = runs().get(ord);
    if (!run || run.end === run.start) return undefined;
    return runOpen(run) ? "in" : "away";
  };

  /** How the agent's answer to a message starts. */
  const answerTo = (turn: ViewItem) => {
    const items = view()?.items ?? [];
    for (let at = turn.ord + 1; at < items.length; at++) {
      const { body, parent } = items[at];
      if (body.kind === "user") break;
      if (body.kind === "agent" && !parent && body.text.trim()) return body.text.trim().slice(0, 240);
    }
    return "";
  };
  // Antigravity cannot go back in a conversation, and no session can in the
  // middle of a turn.
  const canRewind = () => bot()?.cli !== "agy" && !busy();
  const goBack = async (itemId: string) => {
    const occupied = () => view()?.draft || view()?.draftFiles.length || pendingOf(id).length ||
      outbox.list.some((sent) => sent.sessionId === id);
    if (occupied()) return void confirm(t.chat.draftBusy, t.common.close);
    if (await confirm(t.chat.rewindConfirm, t.chat.rewind) && !occupied()) rewind(id, itemId);
  };

  const [renaming, setRenaming] = createSignal(false);
  const rename = (title: string | null) => {
    setRenaming(false);
    if (title?.trim() && title.trim() !== props.session.title) renameSession(id, title.trim());
  };
  // The turn that ended last: what the agent said in it, to copy, and
  // whether there is one to stand a line under.
  const lastTurn = createMemo(() => {
    // Shown once the turn is over: while it runs, every word the agent adds
    // would have it made again.
    if (busy()) return { any: false, text: "", took: 0 };
    const items = view()?.items ?? [];
    const said: string[] = [];
    let lastReply: number | undefined;
    let at = items.length - 1;
    for (; at >= 0 && items[at].body.kind !== "user"; at--) {
      const { body, parent } = items[at];
      if (body.kind === "agent" && !parent && body.text.trim()) {
        lastReply ??= at;
        said.unshift(body.text.trim());
      }
    }
    // From the message that asked to the last thing the turn left.
    const took = at >= 0 ? items[items.length - 1].at - items[at].at : 0;
    const prompt = items[at]?.body;
    const stats = prompt?.kind === "user" ? prompt.stats : undefined;
    return { any: at < items.length - 1, text: said.join("\n\n"), took, stats, lastReply };
  });
  /** What the last request read and wrote, once the CLI has said. */
  const usage = () => (view()?.usage.input ? view()?.usage : undefined);
  /** Whether the agent is at work on a message it has not answered yet. */
  const awaited = () => busy() && (view()?.items.at(-1)?.body.kind ?? "user") === "user";
  const [copied, setCopied] = createSignal(false);
  const copy = () => {
    navigator.clipboard
      ?.writeText(lastTurn().text)
      .then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1400);
      })
      .catch(() => {});
  };
  // Why the last fork did not happen, until a turn starts.
  const [forkProblem, setForkProblem] = createSignal("");
  createEffect(busy, (now) => {
    if (now) setForkProblem("");
  });
  const fork = async () => {
    try {
      select(await forkSession(id));
    } catch (error) {
      setForkProblem(t.chat.forkFailed(reasonOf(error)));
    }
  };

  return (
    <>
      <header class="chat-head">
        <span class="only-narrow">
          <IconButton icon="back" label={t.chat.back} onClick={() => setPane("list")} />
        </span>
        <Show when={bot()}>{(current) => <Avatar index={current().avatar} size={32} />}</Show>
        <div class="chat-title">
          <Show when={renaming()} fallback={<strong title={props.session.title}>{props.session.title || t.side.untitled}</strong>}>
            <TitleInput title={props.session.title} onDone={rename} />
          </Show>
          <span class="chat-meta">
            <Show when={syncing() && (view()?.loaded || view()?.preview?.length)}>
              <span class="sync-badge" role="status" aria-label={t.chat.syncing}>
                <BusyDots />
                <span class="sync-full">{t.chat.syncing}</span>
                <span class="sync-short">{t.chat.syncShort}</span>
              </span>
            </Show>
            <span class="chat-who">
              {bot()?.name} · {machine()?.name}
            </span>
            <Show
              when={props.session.worktree}
              fallback={
                <span class="chat-dir" title={props.session.cwd}>
                  {briefPath(props.session.cwd)}
                </span>
              }
            >
              {(branch) => (
                <span class="chip chip-branch" title={`${branch()} · ${props.session.cwd}`}>{branchLabel(branch())}</span>
              )}
            </Show>
          </span>
        </div>
        <IconButton icon="pin" label={props.session.pinned ? t.side.unpin : t.side.pin} on={props.session.pinned}
          onClick={() => setSession(id, { pinned: !props.session.pinned })} />
        <IconButton icon="search" label={t.search.open} onClick={() => setDialog({ kind: "search" })} />
        <IconButton icon="context" label={t.panel.context} on={panel() === "memory" && selected() === id}
          onClick={() => showPanel(panel() === "memory" && !narrow() ? null : "memory")} />
        <Show when={canSplit(false)}>
          <IconButton icon="columns" label={t.chat.split} onClick={() => split(id, null, false)} />
        </Show>
        <Show when={canSplit(true)}>
          <IconButton icon="rows" label={t.chat.splitBelow} onClick={() => split(id, null, true)} />
        </Show>
        <Menu
          label={t.chat.more}
          items={[
            { label: t.chat.rename, onSelect: () => setRenaming(true) },
            {
              label: props.session.archived ? t.side.unarchive : t.side.archive,
              onSelect: () => setSession(id, { archived: !props.session.archived }),
            },
            ...(paneCount() > 1 && !narrow() ? [{
              label: stacked() ? t.chat.columns : t.chat.rows,
              onSelect: () => stackPanes(!stacked()),
            }] : []),
            ...(paneCount() > 1 ? [{ label: t.chat.closePane, onSelect: () => closePane(id) }] : []),
            { label: t.chat.delete, danger: true, onSelect: () => removeSession(props.session) },
          ]}
        />
        <Show when={props.last}>
          <PanelToggle />
        </Show>
      </header>

      <div class="chat-body">
        <div class="chat-list" ref={list} onScroll={page.onScroll} onClick={onClick} onPointerUp={onTap}>
          <div class="chat-column">
            <Show when={view()?.loaded} fallback={
              <>
                <Show when={syncing() && !view()?.preview?.length}>
                  <div class="sync-placeholder" role="status"><BusyDots />{t.chat.waiting}</div>
                </Show>
                <For each={visibleEdits(view()?.preview ?? [], new Set())}>{(item) => <ItemView item={item} sessionId={id} />}</For>
              </>
            }>
              <For each={visible()} fallback={
                <section class="first-turn">
                  <Weave />
                  <h2>{t.chat.emptySession}</h2>
                  <p>{t.chat.ready(bot()?.name ?? "", byId(hub.projects, props.session.project_id)?.name ?? "")}</p>
                  <div class="start-actions">
                    <button type="button" onClick={() => showPanel("tree")}><Icon name="folder" />{t.panel.tabs.tree}</button>
                    <button type="button" onClick={() => showPanel("git")}><Icon name="branch" />{t.panel.tabs.git}</button>
                    <button type="button" onClick={() => showPanel("memory")}><Icon name="context" />{t.panel.context}</button>
                  </div>
                </section>
              }>
                {(item) => (
                  <>
                    <Show when={leads(item.ord) && bot()}>
                      {(current) => (
                        <div class={{ speaker: true, timed: timed() === item.ord }} data-ord={item.ord}>
                          <Avatar index={current().avatar} size={24} />
                          <strong>{current().name}</strong>
                          <Show when={item.at}>{(at) => <time class="item-time">{clockTime(at())}</time>}</Show>
                        </div>
                      )}
                    </Show>
                    <Show when={runFrom(item.ord)}>
                      {(run) => (
                        <StepsHead
                          run={run()}
                          open={runOpen(run())}
                          onToggle={() => {
                            const [key, next] = [runKey(run()), !runOpen(run())];
                            setToggled((all) => ({ ...all, [key]: next }));
                          }}
                        />
                      )}
                    </Show>
                    <Show when={!item.parent}>
                      <ItemView
                        item={item}
                        sessionId={id}
                        folded={folded(item.ord)}
                        inside={madeIn}
                        onRewind={item.body.kind === "user" && canRewind() ? () => goBack(item.id) : undefined}
                      />
                    </Show>
                    <Show when={replies().has(item.ord) &&
                      folded(item.ord) !== "away" && item.ord !== lastTurn().lastReply &&
                      item.body.kind === "agent" && item.body}>
                      {(reply) => (
                        <footer class="turn-foot reply-actions">
                          <CopyMessage compact text={() => reply().text} />
                          <Show when={replies().get(item.ord)}>{(stats) => <TurnFacts stats={stats()} />}</Show>
                        </footer>
                      )}
                    </Show>
                    <Show when={changes().get(item.ord)}>{(changed) => <TurnChanges sessionId={id} changes={changed()} />}</Show>
                  </>
                )}
              </For>
            </Show>
            {/* What stands under the end of the session, where the page reaches it. */}
            <Show when={page.attached()}>
              {/* The agent has the word before it has said anything. */}
              <Show when={awaited() && bot()}>
                {(current) => (
                  <div class="speaker fresh">
                    <Avatar index={current().avatar} size={24} />
                    <strong>{current().name}</strong>
                  </div>
                )}
              </Show>
              {/* Under the turn that ended last: what it ran on, and what can be done with it. */}
              <Show when={!busy() && view()?.loaded && lastTurn().any}>
                <footer class="turn-foot">
                  <Show when={lastTurn().text}>
                    <button
                      type="button"
                      class="foot-act"
                      title={t.chat.copyAnswer}
                      aria-label={t.chat.copyAnswer}
                      onClick={copy}
                    >
                      <Icon name={copied() ? "check" : "copy"} />
                    </button>
                  </Show>
                    <button
                      type="button"
                      class="foot-act"
                      title={t.chat.forkHere}
                      aria-label={t.chat.forkHere}
                      onClick={fork}
                    >
                      <Icon name="fork" />
                    </button>
                  <TurnFacts stats={lastTurn().stats ?? { elapsed_ms: lastTurn().took, usage: usage() ?? null }} />
                </footer>
              </Show>
              <Switch>
                <Match when={view()?.state === "running"}>
                  <p class="activity">
                    <BusyDots />
                    {t.chat.running}
                  </p>
                </Match>
                <Match when={view()?.state === "needs_input"}>
                  <p class="activity">
                    <StateMark state="needs_input" />
                    {t.chat.needsInput}
                  </p>
                </Match>
              </Switch>
            </Show>
          </div>
        </div>
        <Show when={page.turns().length > 1}>
          <TurnRail turns={page.turns()} list={() => list} answer={answerTo} onGo={page.toTurn} />
        </Show>
        <Show when={page.away()}>
          <button type="button" class="latest" title={t.chat.latest} onClick={page.toEnd}>
            <Icon name="down" />
            <span class="not-narrow">{t.chat.latest}</span>
          </button>
        </Show>
      </div>

      <div class="chat-foot">
        <Switch>
          <Match when={!machine()?.online}>
            <p class="notice-line">{t.link.machineOffline}</p>
          </Match>
          <Match when={daemon() !== "online"}>
            <p class="notice-line">{t.link.machineConnecting}</p>
          </Match>
          <Match when={view()?.syncError}>
            {(text) => <div class="notice-line problem" role="alert">
              {text()} <Button onClick={() => syncSession(id)}>{t.chat.retrySync}</Button>
            </div>}
          </Match>
          <Match when={view()?.error}>{(text) => <p class="notice-line problem">{text()}</p>}</Match>
          <Match when={forkProblem()}>{(text) => <p class="notice-line problem">{text()}</p>}</Match>
        </Switch>
        <Show when={props.session.needs_access}>
          <div class="notice-line">
            {t.chat.restricted}
            <Button disabled={hub.status !== "online"} onClick={async () => {
              if (await confirm(t.chat.restricted, t.chat.confirmAccess)) confirmAccess(id);
            }}>{t.chat.confirmAccess}</Button>
          </div>
        </Show>
        <Composer
          sessionId={id}
          cli={bot()?.cli ?? "claude"}
          session={props.session}
          bot={bot()}
          focus={untrack(() => props.focused)}
          busy={busy()}
          queue={view()?.queue ?? []}
          // Whoever sends a message wants to see what comes of it.
          onSend={page.toEnd}
        />
      </div>
    </>
  );
}

/** The session's title while it is being changed. Enter or leaving the
 *  field keeps the new title, Escape the old one. */
function TitleInput(props: { title: string; onDone: (title: string | null) => void }): JSX.Element {
  let field!: HTMLInputElement;
  let done = false;
  const finish = (title: string | null) => {
    if (done) return;
    done = true;
    props.onDone(title);
  };
  onSettled(() => {
    field.focus();
    field.select();
  });
  return (
    <input
      ref={field}
      class="title-input"
      value={props.title}
      aria-label={t.chat.rename}
      onKeyDown={(event) => {
        if (event.key === "Enter") finish(event.currentTarget.value);
        else if (event.key === "Escape") finish(null);
      }}
      onBlur={(event) => finish(event.currentTarget.value)}
    />
  );
}
