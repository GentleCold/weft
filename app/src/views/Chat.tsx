// The selected session: its items, live, and the composer under them.

import { createEffect, createMemo, createSignal, For, Match, onSettled, Show, Switch, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { compactNumber } from "../lib/format";
import type { LinkStatus } from "../lib/link";
import { byId } from "../lib/list";
import type { Session } from "../proto";
import { deleteSession, hub, machineOf, markRead, renameSession, targetOf } from "../state/hub";
import { content, unwatch, watch } from "../state/sessions";
import { selected, setPane, visible } from "../state/ui";
import { t } from "../strings";
import { Composer } from "./Composer";
import { ItemView } from "./items";
import { CliChip, IconButton, StateMark, Weave } from "./ui";

export function Chat(): JSX.Element {
  const session = createMemo(() => byId(hub.sessions, selected() ?? undefined));
  return (
    <main class="chat">
      <Show
        when={session()}
        keyed
        fallback={
          <div class="chat-empty">
            <Weave />
            <p>{hub.loaded ? t.chat.empty : t.link.connecting}</p>
          </div>
        }
      >
        {(current) => <SessionPane session={current} />}
      </Show>
    </main>
  );
}

/** One session on screen. Created anew when another session is selected. */
function SessionPane(props: { session: Session }): JSX.Element {
  // The pane belongs to one session for its whole life.
  const id = untrack(() => props.session.id);
  const bot = createMemo(() => byId(hub.bots, props.session.bot_id));
  const machine = createMemo(() => machineOf(bot()));
  const view = () => content.views[id];
  const daemon = (): LinkStatus => (machine() && content.daemons[machine()!.id]) || "connecting";

  // Follow the session wherever its machine is reachable; a changed address
  // moves the subscription.
  const target = createMemo(() => targetOf(id), { equals: (a, b) => a?.url === b?.url && a?.token === b?.token });
  createEffect(target, (where) => {
    if (!where) return;
    watch(id, where);
    return () => unwatch(id);
  });

  // Looking at a session reads it, on every device.
  createEffect(
    () => props.session.unread && visible(),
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
  createEffect(
    () => {
      const items = view()?.items ?? [];
      // Every change to the last item moves the bottom.
      return [items.length, items.at(-1)?.seq, view()?.state];
    },
    () => {
      if (pinned) list.scrollTop = list.scrollHeight;
    },
  );
  onSettled(toBottom);

  const rename = () => {
    const title = window.prompt(t.chat.renamePrompt, props.session.title);
    if (title?.trim()) renameSession(id, title);
  };
  const remove = () => {
    if (window.confirm(t.chat.deleteConfirm)) deleteSession(id);
  };

  return (
    <>
      <header class="chat-head">
        <span class="only-narrow">
          <IconButton icon="back" label={t.chat.back} onClick={() => setPane("list")} />
        </span>
        <div class="chat-title">
          <strong>{props.session.title || t.side.untitled}</strong>
          <span class="chat-meta">
            <Show when={bot()}>{(current) => <CliChip cli={current().cli} />}</Show>
            <span class="muted">
              {bot()?.name} · {machine()?.name}
            </span>
            <Show when={view()?.usage.input}>
              {(tokens) => <span class="muted">{t.chat.context(compactNumber(tokens()))}</span>}
            </Show>
          </span>
        </div>
        <IconButton icon="edit" label={t.chat.rename} onClick={rename} />
        <IconButton icon="trash" label={t.chat.delete} onClick={remove} />
      </header>

      <div class="chat-list" ref={list} onScroll={onScroll}>
        <div class="chat-column">
          <Show when={view()?.loaded} fallback={<p class="hint">{t.chat.loading}</p>}>
            <For each={view()!.items} fallback={<p class="hint">{t.chat.emptySession}</p>}>
              {(item) => <ItemView item={item} sessionId={id} />}
            </For>
          </Show>
          <Switch>
            <Match when={view()?.state === "running"}>
              <p class="activity">
                <Weave busy />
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
        </div>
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
        </Switch>
        <Composer
          sessionId={id}
          busy={view()?.state === "running" || view()?.state === "needs_input"}
          disabled={!machine()?.online || daemon() !== "online"}
        />
      </div>
    </>
  );
}
