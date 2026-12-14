// Projects, their bots and the bots' sessions.

import { createMemo, createSignal, For, Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import { mac, touch } from "../lib/device";
import { delayText, relativeTime } from "../lib/format";
import { byId } from "../lib/list";
import type { Bot, Project, Session } from "../proto";
import { createSession, hub, setSession } from "../state/hub";
import { fold, isFolded, select, selected, setDialog, shown, split } from "../state/ui";
import { appUpdate, behind } from "../state/update";
import { t } from "../strings";
import { Avatar } from "./avatar";
import { FolderIcon } from "./fileicon";
import { JoinCommand } from "./JoinCommand";
import { removeSession } from "./session";
import {
  Button,
  CliChip,
  Icon,
  type IconName,
  IconButton,
  Menu,
  type MenuItem,
  MenuList,
  StateMark,
  Weave,
} from "./ui";

/** A bot's sessions in the order the list shows them, and how deep each
 *  stands: a fork comes right under the session it began as a copy of, one
 *  step in. A family stands where its newest member would among the rest,
 *  and the pinned ones stand first. */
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
  const newestFirst = (a: Session, b: Session) =>
    Number(b.pinned) - Number(a.pinned) || newest.get(b.id)! - newest.get(a.id)!;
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

/** An answer that takes this long, in ms, is one the user feels. */
const SLOW = 600;

export function Sidebar(): JSX.Element {
  return (
    <aside class="side">
      <header class="side-head">
        <Weave />
        <strong>Weft</strong>
        {/* The link to the hub: how long it takes to answer, since what feels
            slow has a number, or that it is gone. */}
        <Show
          when={hub.status === "online"}
          fallback={
            <Show when={hub.loaded}>
              <span class="side-delay slow" role="status" title={t.link.hubOffline}>
                {t.link.hubRetrying}
              </span>
            </Show>
          }
        >
          <Show when={hub.delay !== null}>
            <span class={{ "side-delay": true, slow: hub.delay! >= SLOW }} title={t.link.hubDelay}>
              {delayText(hub.delay!)}
            </span>
          </Show>
        </Show>
        <span class="grow" />
        <IconButton
          icon="plus"
          label={t.side.newProject}
          onClick={() => setDialog({ kind: "project", project: null })}
        />
        <IconButton
          icon="sliders"
          label={t.side.settings}
          mark={appUpdate() || behind().length > 0 ? t.update.mark : undefined}
          onClick={() => setDialog({ kind: "settings" })}
        />
      </header>
      <button type="button" class="side-search" onClick={() => setDialog({ kind: "search" })}>
        <Icon name="search" />
        <span>{t.search.open}</span>
        <Show when={!touch}>
          <kbd>{mac ? "⌘K" : "Ctrl K"}</kbd>
        </Show>
      </button>
      <div class="side-list">
        <Show when={hub.loaded} fallback={<p class="hint">{t.link.connecting}</p>}>
          <Show when={hub.machines.length === 0}>
            <div class="hint">
              <p>{t.side.noMachines}</p>
              <JoinCommand />
            </div>
          </Show>
          <Show when={hub.machines.length > 0 && hub.projects.length === 0}>
            <div class="hint">
              <p>{t.side.noProjects}</p>
              <Button kind="primary" onClick={() => setDialog({ kind: "project", project: null })}>
                {t.side.newProject}
              </Button>
            </div>
          </Show>
          <For each={hub.projects}>{(project) => <ProjectGroup project={project} />}</For>
        </Show>
      </div>
    </aside>
  );
}

/** A directory on a machine, and the bots that work in it. A click on its
 *  line folds the bots away; a folded project still says that something in
 *  it waits to be read. */
function ProjectGroup(props: { project: Project }): JSX.Element {
  const machine = createMemo(() => byId(hub.machines, props.project.machine_id));
  const bots = createMemo(() => hub.bots.filter((bot) => bot.project_id === props.project.id));
  const open = () => !isFolded(props.project.id);
  const unread = createMemo(() =>
    hub.sessions.some((session) => session.unread && bots().some((bot) => bot.id === session.bot_id)),
  );
  const newBot = () => setDialog({ kind: "bot", bot: null, projectId: props.project.id });
  return (
    <section class="project">
      <header class="project-head">
        <button
          type="button"
          class={{ "project-fold": true, open: open() }}
          title={props.project.cwd}
          aria-expanded={open() ? "true" : "false"}
          onClick={() => fold(props.project.id)}
        >
          <Icon name="chevron" />
          <FolderIcon open={open()} />
          <strong class="project-name">{props.project.name}</strong>
          <span class="muted project-where">{machine()?.name}</span>
          <Show when={!machine()?.online}>
            <span class="chip chip-off">{t.side.offline}</span>
          </Show>
          <Show when={!open() && unread()}>
            <span class="state-mark unread" title={t.side.unread} />
          </Show>
        </button>
        <Menu
          label={t.side.more}
          items={[
            { label: t.side.newBot, onSelect: newBot },
            { label: t.side.editProject, onSelect: () => setDialog({ kind: "project", project: props.project }) },
          ]}
        />
      </header>
      <Show when={open()}>
        <For
          each={bots()}
          fallback={
            <div class="hint project-empty">
              <p>{t.side.noBots}</p>
              <Button onClick={newBot}>{t.side.newBot}</Button>
            </div>
          }
        >
          {(bot) => <BotGroup bot={bot} />}
        </For>
      </Show>
    </section>
  );
}

function BotGroup(props: { bot: Bot }): JSX.Element {
  const mine = createMemo(() => hub.sessions.filter((entry) => entry.bot_id === props.bot.id));
  const sessions = createMemo(() => lineage(mine().filter((entry) => !entry.archived)));
  const archived = createMemo(() =>
    mine()
      .filter((entry) => entry.archived)
      .sort((a, b) => b.updated_at - a.updated_at),
  );
  const [shelf, setShelf] = createSignal(false);
  const start = async () => {
    try {
      select(await createSession(props.bot.id));
    } catch {
      // The hub is unreachable; the head of the list already says so.
    }
  };
  return (
    <section class="bot">
      <header class="bot-head">
        <Avatar index={props.bot.avatar} size={26} />
        <strong class="bot-name">{props.bot.name}</strong>
        <CliChip cli={props.bot.cli} />
        <span class="grow" />
        <Menu
          label={t.side.more}
          items={[
            { label: t.side.newSessionIn, onSelect: () => setDialog({ kind: "session", bot: props.bot }) },
            // Antigravity cannot copy a conversation.
            ...(props.bot.cli === "agy"
              ? []
              : [{ label: t.local.open, onSelect: () => setDialog({ kind: "local", bot: props.bot }) }]),
            {
              label: t.side.editBot,
              onSelect: () => setDialog({ kind: "bot", bot: props.bot, projectId: props.bot.project_id }),
            },
          ]}
        />
        <IconButton icon="plus" label={t.side.newSession} onClick={start} />
      </header>
      <For
        each={sessions().order}
        fallback={
          <Show when={archived().length === 0}>
            <p class="muted bot-empty">{t.side.noSessions}</p>
          </Show>
        }
      >
        {(session) => <SessionRow session={session} depth={sessions().depths.get(session.id) ?? 0} />}
      </For>
      <Show when={archived().length > 0}>
        <button
          type="button"
          class={{ "row-shelf": true, open: shelf() }}
          aria-expanded={shelf() ? "true" : "false"}
          onClick={() => setShelf((was) => !was)}
        >
          <Icon name="chevron" />
          {t.side.archived(archived().length)}
        </button>
        <Show when={shelf()}>
          <For each={archived()}>{(session) => <SessionRow session={session} depth={0} />}</For>
        </Show>
      </Show>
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
 *  row's time gives way to the buttons that pin, archive and delete it. */
function SessionRow(props: { session: Session; depth: number }): JSX.Element {
  const current = () => selected() === props.session.id;
  // A long press, or the other mouse button, lists what the buttons do:
  // a finger has nothing to point with.
  const [menu, setMenu] = createSignal(false);
  let row!: HTMLDivElement;
  const acts = (): MenuItem[] => [
    ...(props.session.archived
      ? []
      : [
          {
            label: props.session.pinned ? t.side.unpin : t.side.pin,
            onSelect: () => setSession(props.session.id, { pinned: !props.session.pinned }),
          },
        ]),
    {
      label: props.session.archived ? t.side.unarchive : t.side.archive,
      onSelect: () => setSession(props.session.id, { archived: !props.session.archived }),
    },
    { label: t.chat.delete, danger: true, onSelect: () => removeSession(props.session) },
  ];
  return (
    <div
      ref={row}
      onContextMenu={(event) => {
        event.preventDefault();
        setMenu(true);
      }}
      class={{
        row: true,
        pressed: menu(),
        current: current(),
        beside: !current() && shown().includes(props.session.id),
        unread: props.session.unread,
        forked: props.depth > 0,
        shelved: props.session.archived,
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
        <Show when={props.session.pinned && !props.session.archived}>
          <span class="row-branch" title={t.side.pinned}>
            <Icon name="pin" />
          </span>
        </Show>
        <span class="row-time">{relativeTime(props.session.updated_at)}</span>
      </button>
      <span class="row-acts">
        <Show when={!props.session.archived}>
          <RowAct
            icon="pin"
            label={props.session.pinned ? t.side.unpin : t.side.pin}
            onClick={() => setSession(props.session.id, { pinned: !props.session.pinned })}
          />
        </Show>
        <RowAct
          icon="archive"
          label={props.session.archived ? t.side.unarchive : t.side.archive}
          onClick={() => setSession(props.session.id, { archived: !props.session.archived })}
        />
        <RowAct icon="trash" label={t.chat.delete} danger onClick={() => removeSession(props.session)} />
      </span>
      <Show when={menu()}>
        <MenuList items={acts()} within={() => row} onClose={() => setMenu(false)} />
      </Show>
    </div>
  );
}

function RowAct(props: { icon: IconName; label: string; danger?: boolean; onClick: () => void }): JSX.Element {
  return (
    <button
      type="button"
      class={{ "row-act": true, danger: !!props.danger }}
      title={props.label}
      aria-label={props.label}
      onClick={props.onClick}
    >
      <Icon name={props.icon} />
    </button>
  );
}
