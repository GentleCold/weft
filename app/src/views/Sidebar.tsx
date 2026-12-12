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
import { Button, CliChip, Icon, IconButton, Menu, StateMark, Weave } from "./ui";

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
  const sessions = createMemo(() =>
    hub.sessions.filter((entry) => entry.bot_id === props.bot.id).sort((a, b) => b.updated_at - a.updated_at),
  );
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
      <For each={sessions()} fallback={<p class="muted bot-empty">{t.side.noSessions}</p>}>
        {(session) => <SessionRow session={session} />}
      </For>
    </section>
  );
}

/** A click shows the session in the pane the user is in; with Ctrl or
 *  Command held, in a new pane beside it. */
/** What a fork's mark says: which session it began as a copy of, while that one exists. */
function forkTitle(sourceId: string): string {
  const source = byId(hub.sessions, sourceId);
  return source ? t.side.forkOf(source.title || t.side.untitled) : t.side.fork;
}

function SessionRow(props: { session: Session }): JSX.Element {
  const current = () => selected() === props.session.id;
  return (
    <button
      type="button"
      class={{
        row: true,
        current: current(),
        beside: !current() && shown().includes(props.session.id),
        unread: props.session.unread,
      }}
      onClick={(event) =>
        event.ctrlKey || event.metaKey ? split(selected(), props.session.id) : select(props.session.id)
      }
    >
      <StateMark state={props.session.state} unread={props.session.unread} />
      <span class="row-title">{props.session.title || t.side.untitled}</span>
      <Show when={props.session.forked_from}>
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
  );
}
