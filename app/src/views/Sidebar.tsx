// Bots and their sessions.

import { createMemo, For, Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import { relativeTime } from "../lib/format";
import type { Bot, Session } from "../proto";
import { createSession, hub, machineOf } from "../state/hub";
import { select, selected, setDialog } from "../state/ui";
import { t } from "../strings";
import { Button, CliChip, IconButton, StateMark, Weave } from "./ui";

export function Sidebar(): JSX.Element {
  return (
    <aside class="side">
      <header class="side-head">
        <Weave />
        <strong>Weft</strong>
        <span class="grow" />
        <IconButton icon="plus" label={t.side.newBot} onClick={() => setDialog({ kind: "bot", bot: null })} />
        <IconButton icon="sliders" label={t.side.settings} onClick={() => setDialog({ kind: "settings" })} />
      </header>
      <div class="side-list">
        <Show when={hub.loaded} fallback={<p class="hint">{t.link.connecting}</p>}>
          <Show when={hub.machines.length === 0}>
            <div class="hint">
              <p>{t.side.noMachines}</p>
              <pre>{t.side.noMachinesCommand}</pre>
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
        <IconButton icon="edit" label={t.side.editBot} onClick={() => setDialog({ kind: "bot", bot: props.bot })} />
        <IconButton icon="plus" label={t.side.newSession} onClick={start} />
      </header>
      <For each={sessions()} fallback={<p class="muted bot-empty">{t.side.noSessions}</p>}>
        {(session) => <SessionRow session={session} />}
      </For>
    </section>
  );
}

function SessionRow(props: { session: Session }): JSX.Element {
  return (
    <button
      type="button"
      class={{ row: true, current: selected() === props.session.id, unread: props.session.unread }}
      onClick={() => select(props.session.id)}
    >
      <StateMark state={props.session.state} unread={props.session.unread} />
      <span class="row-title">{props.session.title || t.side.untitled}</span>
      <span class="row-time">{relativeTime(props.session.updated_at)}</span>
    </button>
  );
}
