// A pane: one session, its items, live, and the composer under them. Panes
// stand side by side; the user is in one of them.

import { createEffect, createMemo, createSignal, For, Match, onSettled, Show, Switch, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { changesByTurn } from "../lib/changes";
import { touch } from "../lib/device";
import { compactNumber, reasonOf } from "../lib/format";
import type { LinkStatus } from "../lib/link";
import { byId } from "../lib/list";
import { briefPath } from "../lib/paths";
import { type Run, stepRuns } from "../lib/steps";
import type { Session } from "../proto";
import { forkSession, hub, machineOf, markRead, renameSession, targetOf } from "../state/hub";
import { content, rewind, unwatch, type ViewItem, watch } from "../state/sessions";
import {
  canSplit,
  closePane,
  confirm,
  focusPane,
  looking,
  paneCount,
  panel,
  select,
  selected,
  setPane,
  showPanel,
  shown,
  split,
} from "../state/ui";
import { t } from "../strings";
import { Avatar } from "./avatar";
import { Composer } from "./Composer";
import { ItemView, StepsHead, TurnChanges } from "./items";
import { removeSession } from "./session";
import { TurnRail } from "./TurnRail";
import { Icon, IconButton, Menu, StateMark, Weave } from "./ui";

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
        onClick={() => showPanel(panel() ? null : "changes")}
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
  // The keyboard follows the user into the pane.
  createEffect(focused, (now) => {
    if (!now || touch || root.contains(document.activeElement)) return;
    root.querySelector<HTMLTextAreaElement>(".composer textarea")?.focus();
  });
  return (
    <main
      ref={root}
      class={{ chat: true, focused: focused() }}
      style={{ "flex-grow": props.share }}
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
              <p>{hub.loaded ? t.chat.empty : t.link.connecting}</p>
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
function SessionPane(props: { session: Session; focused: boolean; last: boolean }): JSX.Element {
  const id = untrack(() => props.session.id);
  const bot = createMemo(() => byId(hub.bots, props.session.bot_id));
  const machine = createMemo(() => machineOf(bot()));
  const view = () => content.views[id];
  const daemon = (): LinkStatus => (machine() && content.daemons[machine()!.id]) || "connecting";

  // Follow the session to the machine it lives on.
  const target = createMemo(() => targetOf(id), { equals: (a, b) => a?.machineId === b?.machineId });
  createEffect(target, (where) => {
    if (!where) return;
    watch(id, where);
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

  let list!: HTMLDivElement;
  // The view follows new output only while the reader is at the bottom.
  let pinned = true;
  const [away, setAway] = createSignal(false);
  const toBottom = () => {
    pinned = true;
    setAway(false);
    list.scrollTop = list.scrollHeight;
  };
  const onScroll = () => {
    pinned = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
    setAway(!pinned);
  };
  // Opening a step is reading it: the view stays on it instead of following
  // the bottom, and says where it stands once the step has unfolded.
  const onClick = (event: MouseEvent) => {
    if (!(event.target as Element).closest(".fold-head, .steps-head")) return;
    pinned = false;
    requestAnimationFrame(() => requestAnimationFrame(onScroll));
  };
  onSettled(() => {
    toBottom();
    // Whatever moves the bottom keeps it in view: new output, an answer
    // picked in a form, a picture that loads, the queue growing under the list.
    const watcher = new ResizeObserver(() => {
      if (pinned) list.scrollTop = list.scrollHeight;
    });
    watcher.observe(list);
    watcher.observe(list.firstElementChild!);
    return () => watcher.disconnect();
  });

  const busy = () => view()?.state === "running" || view()?.state === "needs_input";
  // What each finished turn changed, shown under the turn's last item.
  const changes = createMemo(() => changesByTurn(view()?.items ?? [], !busy()));
  /** Whether the item at `ord` opens the agent's side of a turn. */
  const leads = (ord: number) => {
    const items = view()?.items ?? [];
    return items[ord]?.body.kind !== "user" && (ord === 0 || items[ord - 1]?.body.kind === "user");
  };

  // A run of steps reads as one line once the agent has moved on; the run
  // it is still adding to shows its steps. A click on the line overrides
  // either, kept by the id of the run's first item.
  const runs = createMemo(() => stepRuns(view()?.items ?? []));
  const [toggled, setToggled] = createSignal<Record<string, boolean>>({});
  const runKey = (run: Run) => view()?.items[run.start]?.id ?? "";
  const runOpen = (run: Run) =>
    toggled()[runKey(run)] ?? (view()?.state === "running" && run.end === (view()?.items.length ?? 0) - 1);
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

  // The user's own messages: the rail beside the list shows them, and the
  // session can go back to before one.
  const turns = createMemo(() => (view()?.items ?? []).filter((item) => item.body.kind === "user"));
  /** How the agent's answer to a message starts. */
  const answerTo = (turn: ViewItem) => {
    const items = view()?.items ?? [];
    for (let at = turn.ord + 1; at < items.length; at++) {
      const body = items[at].body;
      if (body.kind === "user") break;
      if (body.kind === "agent" && body.text.trim()) return body.text.trim().slice(0, 240);
    }
    return "";
  };
  // Antigravity cannot go back in a conversation, and no session can in the
  // middle of a turn.
  const canRewind = () => bot()?.cli !== "agy" && !busy();
  const goBack = async (itemId: string) => {
    if (await confirm(t.chat.rewindConfirm, t.chat.rewind)) rewind(id, itemId);
  };

  const [renaming, setRenaming] = createSignal(false);
  const rename = (title: string | null) => {
    setRenaming(false);
    if (title?.trim() && title.trim() !== props.session.title) renameSession(id, title.trim());
  };
  // The turn that ended last: what the agent said in it, to copy, and
  // whether there is one to stand a line under.
  const lastTurn = createMemo(() => {
    const items = view()?.items ?? [];
    const said: string[] = [];
    let at = items.length - 1;
    for (; at >= 0 && items[at].body.kind !== "user"; at--) {
      const body = items[at].body;
      if (body.kind === "agent" && body.text.trim()) said.unshift(body.text.trim());
    }
    return { any: at < items.length - 1, text: said.join("\n\n") };
  });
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
          <Show when={renaming()} fallback={<strong>{props.session.title || t.side.untitled}</strong>}>
            <TitleInput title={props.session.title} onDone={rename} />
          </Show>
          <span class="chat-meta">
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
                <span class="chip chip-branch" title={props.session.cwd}>
                  {branch()}
                </span>
              )}
            </Show>
          </span>
        </div>
        <Menu
          label={t.chat.more}
          items={[
            { label: t.chat.rename, onSelect: () => setRenaming(true) },
            ...(canSplit() ? [{ label: t.chat.split, onSelect: () => split(id) }] : []),
            ...(paneCount() > 1 ? [{ label: t.chat.closePane, onSelect: () => closePane(id) }] : []),
            { label: t.chat.delete, danger: true, onSelect: () => removeSession(props.session) },
          ]}
        />
        <Show when={props.last}>
          <PanelToggle />
        </Show>
      </header>

      <div class="chat-body">
        <div class="chat-list" ref={list} onScroll={onScroll} onClick={onClick}>
          <div class="chat-column">
            <Show when={view()?.loaded} fallback={<p class="hint">{t.chat.loading}</p>}>
              <For each={view()!.items} fallback={<p class="hint">{t.chat.emptySession}</p>}>
                {(item) => (
                  <>
                    <Show when={leads(item.ord) && bot()}>
                      {(current) => (
                        <div class="speaker">
                          <Avatar index={current().avatar} size={24} />
                          <strong>{current().name}</strong>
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
                    <ItemView
                      item={item}
                      sessionId={id}
                      folded={folded(item.ord)}
                      onRewind={item.body.kind === "user" && canRewind() ? () => goBack(item.id) : undefined}
                    />
                    <Show when={changes().get(item.ord)}>{(changed) => <TurnChanges changes={changed()} />}</Show>
                  </>
                )}
              </For>
            </Show>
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
                {/* Antigravity cannot copy a conversation. */}
                <Show when={bot()?.cli !== "agy"}>
                  <button
                    type="button"
                    class="foot-act"
                    title={t.chat.forkHere}
                    aria-label={t.chat.forkHere}
                    onClick={fork}
                  >
                    <Icon name="fork" />
                  </button>
                </Show>
                <span class="foot-fact mono">{bot()?.model || t.chat.defaultModel}</span>
                <Show when={view()?.usage.input}>
                  {(tokens) => <span class="foot-fact">{t.chat.context(compactNumber(tokens()))}</span>}
                </Show>
              </footer>
            </Show>
            <Switch>
              <Match when={view()?.state === "running"}>
                <p class="activity">
                  <Weave busy />
                  <span class="shimmer">{t.chat.running}</span>
                </p>
              </Match>
              <Match when={view()?.state === "needs_input"}>
                <p class="activity">
                  <StateMark state="needs_input" />
                  {t.chat.needsInput}
                </p>
              </Match>
            </Switch>
          </div>
        </div>
        <Show when={turns().length > 1}>
          <TurnRail turns={turns()} list={() => list} answer={answerTo} onJump={() => (pinned = false)} />
        </Show>
      </div>

      <div class="chat-foot">
        <Show when={away()}>
          <button type="button" class="latest" onClick={toBottom}>
            {t.chat.latest}
          </button>
        </Show>
        <Switch>
          <Match when={!machine()?.online}>
            <p class="notice-line">{t.link.machineOffline}</p>
          </Match>
          <Match when={daemon() !== "online"}>
            <p class="notice-line">{t.link.machineConnecting}</p>
          </Match>
          <Match when={view()?.error}>{(text) => <p class="notice-line problem">{text()}</p>}</Match>
          <Match when={forkProblem()}>{(text) => <p class="notice-line problem">{text()}</p>}</Match>
        </Switch>
        <Composer
          sessionId={id}
          cli={bot()?.cli ?? "claude"}
          focus={untrack(() => props.focused)}
          busy={busy()}
          disabled={!machine()?.online || daemon() !== "online"}
          queue={view()?.queue ?? []}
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
