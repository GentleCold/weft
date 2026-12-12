// Bots and their sessions.

import { createMemo, For, Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import { relativeTime } from "../lib/format";
import { byId } from "../lib/list";
import type { Bot, Session } from "../proto";
import { createSession, hub, machineOf } from "../state/hub";
import { select, selected, setDialog, shown, split } from "../state/ui";
import { appUpdate, behind } from "../state/update";
import { t } from "../strings";
import { Avatar } from "./avatar";
import { JoinCommand } from "./JoinCommand";
import { removeSession } from "./session";
import { Button, CliChip, Icon, IconButton, Menu, StateMark, Weave } from "./ui";

/** A bot's sessions in the order the list shows them, and how deep each
 *  stands: a fork comes right under the session it began as a copy of, one
 *  step in. A family stands where its newest member would among the rest. */
function lineage(sessions: Session[]): { order: Session[]; depths: Map<string, number> } {
  const forks = new Map<string, Session[]>();
  const roots: Session[] = [];
  for (const session of sessions) {
    const source = session.forked_from;
    if (source && byId(sessions, source)) forks.set(source, [...(forks.get(source) ?? []), session]);
    else roots.push(session);
  }
  const newest = new Map<string, number>();
  const stamp = (session: Session): number => {
    const at = Math.max(session.updated_at, ...(forks.get(session.id) ?? []).map(stamp));
    newest.set(session.id, at);
    return at;
  };
  roots.forEach(stamp);
  const newestFirst = (a: Session, b: Session) => newest.get(b.id)! - newest.get(a.id)!;
  const order: Session[] = [];
  const depths = new Map<string, number>();
  const place = (session: Session, depth: number) => {
    order.push(session);
    depths.set(session.id, depth);
    for (const fork of (forks.get(session.id) ?? []).sort(newestFirst)) place(fork, depth + 1);
  };
  for (const root of roots.sort(newestFirst)) place(root, 0);
  return { order, depths };
}

export function Sidebar(): JSX.Element {
  return (
    <aside class="side">
      <header class="side-head">
        <Weave />
        <strong>Weft</strong>
        <span class="grow" />
        <IconButton icon="plus" label={t.side.newBot} onClick={() => setDialog({ kind: "bot", bot: null })} />
        <IconButton
          icon="sliders"
          label={t.side.settings}
          mark={appUpdate() || behind().length > 0 ? t.update.mark : undefined}
          onClick={() => setDialog({ kind: "settings" })}
        />
      </header>
      <div class="side-list">
        <Show when={hub.loaded} fallback={<p class="hint">{t.link.connecting}</p>}>
          <Show when={hub.machines.length === 0}>
            <div class="hint">
              <p>{t.side.noMachines}</p>
              <JoinCommand />
            </div>
          </Show>
          <Show when={hub.machines.length > 0 && hub.bots.length === 0}>
            <div class="hint">
              <p>{t.side.noBots}</p>
              <Button kind="primary" onClick={() => setDialog({ kind: "bot", bot: null })}>
                {t.side.newBot}
              </Button>
            </div>
          </Show>
          <For each={hub.bots}>{(bot) => <BotGroup bot={bot} />}</For>
        </Show>
      </div>
    </aside>
  );
}

function BotGroup(props: { bot: Bot }): JSX.Element {
  const machine = createMemo(() => machineOf(props.bot));
  const sessions = createMemo(() => lineage(hub.sessions.filter((entry) => entry.bot_id === props.bot.id)));
  const start = async () => {
    try {
      select(await createSession(props.bot.id));
    } catch {
      // The hub is unreachable; the banner already says so.
    }
  };
  return (
    <section class="bot">
      <header class="bot-head">
        <Avatar index={props.bot.avatar} size={32} />
        <div class="bot-name">
          <strong>{props.bot.name}</strong>
          <span class="bot-meta">
            <CliChip cli={props.bot.cli} />
            <span class="muted">{machine()?.name}</span>
            <Show when={!machine()?.online}>
              <span class="chip chip-off">{t.side.offline}</span>
            </Show>
          </span>
        </div>
        <Menu
          label={t.side.more}
          items={[
            { label: t.side.newSessionIn, onSelect: () => setDialog({ kind: "session", bot: props.bot }) },
            { label: t.side.editBot, onSelect: () => setDialog({ kind: "bot", bot: props.bot }) },
          ]}
        />
        <IconButton icon="plus" label={t.side.newSession} onClick={start} />
      </header>
      <For each={sessions().order} fallback={<p class="muted bot-empty">{t.side.noSessions}</p>}>
        {(session) => <SessionRow session={session} depth={sessions().depths.get(session.id) ?? 0} />}
      </For>
    </section>
  );
}

/** What a fork's mark says: which session it began as a copy of, while that one exists. */
function forkTitle(sourceId: string): string {
  const source = byId(hub.sessions, sourceId);
  return source ? t.side.forkOf(source.title || t.side.untitled) : t.side.fork;
}

/** A click shows the session in the pane the user is in; with Ctrl or
 *  Command held, in a new pane beside it. `depth` is how many forks lie
 *  between the session and the one its family began with: the row stands
 *  that far in, hung from the row it was copied from. Under the pointer the
 *  row's time gives way to the button that deletes the session. */
function SessionRow(props: { session: Session; depth: number }): JSX.Element {
  const current = () => selected() === props.session.id;
  return (
    <div
      class={{
        row: true,
        current: current(),
        beside: !current() && shown().includes(props.session.id),
        unread: props.session.unread,
        forked: props.depth > 0,
      }}
      style={{ "--depth": Math.min(props.depth, 5) }}
    >
      <button
        type="button"
        class="row-main"
        onClick={(event) =>
          event.ctrlKey || event.metaKey ? split(selected(), props.session.id) : select(props.session.id)
        }
      >
        <Show when={props.depth > 0}>
          <span class="row-elbow" title={forkTitle(props.session.forked_from ?? "")} />
        </Show>
        <StateMark state={props.session.state} unread={props.session.unread} />
        <span class="row-title">{props.session.title || t.side.untitled}</span>
        {/* A fork whose source is gone has nothing to hang from: a mark says what it is. */}
        <Show when={props.depth === 0 && props.session.forked_from}>
          {(source) => (
            <span class="row-branch" title={forkTitle(source())}>
              <Icon name="fork" />
            </span>
          )}
        </Show>
        <Show when={props.session.worktree}>
          {(branch) => (
            <span class="row-branch" title={t.side.worktree(branch())}>
              <Icon name="branch" />
            </span>
          )}
        </Show>
        <span class="row-time">{relativeTime(props.session.updated_at)}</span>
      </button>
      <button
        type="button"
        class="row-act"
        title={t.chat.delete}
        aria-label={t.chat.delete}
        onClick={() => removeSession(props.session)}
      >
        <Icon name="trash" />
      </button>
    </div>
  );
}
