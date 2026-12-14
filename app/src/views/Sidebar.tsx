// Projects, their bots and the bots' sessions.

import { createMemo, createSignal, For, Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import { mac, touch } from "../lib/device";
import { delayText, relativeTime } from "../lib/format";
import { byId } from "../lib/list";
import type { Bot, Machine, Project, Session } from "../proto";
import { hub, setSession, targetOfMachine } from "../state/hub";
import { connectMachine, content } from "../state/sessions";
import { newTerminal, resumeTerminal } from "../state/terminals";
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
          <kbd>{mac ? "⌘F" : "Ctrl F"}</kbd>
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
          <For each={hub.machines}>{(machine) => <MachineGroup machine={machine} />}</For>
        </Show>
      </div>
    </aside>
  );
}

function MachineGroup(props: { machine: Machine }): JSX.Element {
  const id = () => props.machine.id;
  const bots = createMemo(() => hub.bots.filter((bot) => bot.machine_id === id()));
  const projects = createMemo(() => hub.projects.filter((project) => project.machine_id === id()));
  const open = () => !isFolded(id());
  const [list, setList] = createSignal(false);
  const running = () => content.terminals[id()];
  const toggle = () => {
    const target = targetOfMachine(id());
    if (target) connectMachine(target);
    setList((shown) => !shown);
  };
  return (
    <section class="machine-group">
      <header class="machine-head">
        <button type="button" class={{ "project-fold": true, open: open() }} title={props.machine.name}
          aria-expanded={open() ? "true" : "false"} onClick={() => fold(id())}>
          <Icon name="chevron" />
          <strong class="machine-name">{props.machine.name}</strong>
          <Show when={!props.machine.online}><span class="chip chip-off">{t.side.offline}</span></Show>
        </button>
        <button type="button" class="machine-shell" title={t.term.list(props.machine.name)}
          aria-expanded={list() ? "true" : "false"} onClick={toggle}>
          <Icon name="terminal" />{t.term.name}
          <Show when={running() && content.daemons[id()] === "online"}><b>{running().length}</b></Show>
        </button>
      </header>
      <Show when={list()}>
        <div class="shell-list">
          <div class="shell-actions">
            <button type="button" disabled={!props.machine.online} onClick={() => newTerminal(id())}>
              <Icon name="plus" />{t.term.home}
            </button>
            <Show when={projects().length && props.machine.online}>
              <Menu label={t.term.another} items={projects().map((project) => ({
                label: t.term.project(project.name), onSelect: () => newTerminal(id(), project.cwd),
              }))} />
            </Show>
          </div>
          <Show when={content.daemons[id()] === "online" && running()}
            fallback={<p class="muted">{props.machine.online ? t.term.waiting : t.term.offline}</p>}>
            <For each={running()} keyed={(entry) => entry.id} fallback={<p class="muted">{t.term.empty}</p>}>
              {(terminal, at) => (
                <button type="button" class="shell-row" onClick={() => resumeTerminal(id(), terminal())} title={terminal().cwd}>
                  <span class="state-mark" data-term="running" />{t.term.numbered(at() + 1)}
                  <bdi>{terminal().cwd}</bdi><time>{relativeTime(terminal().at / 1000)}</time>
                </button>
              )}
            </For>
          </Show>
        </div>
      </Show>
      <Show when={open()}>
        <div class="space-tools">
          <button type="button" onClick={() => setDialog({ kind: "bot", bot: null, machineId: id() })}>
            <Icon name="plus" />{t.side.newBot}
          </button>
          <button type="button" onClick={() => setDialog({ kind: "project", project: null, machineId: id() })}>
            <Icon name="folder" />{t.side.newProject}
          </button>
        </div>
        <div class="space-bots">
          <For each={bots()}>{(bot) => (
            <button type="button" title={t.side.editBot} onClick={() => setDialog({ kind: "bot", bot, machineId: id() })}>
              <Avatar index={bot.avatar} size={18} /><bdi>{bot.name}</bdi><Icon name="edit" />
            </button>
          )}</For>
        </div>
        <For each={projects()}>{(project) => <ProjectGroup project={project} />}</For>
      </Show>
    </section>
  );
}

function ProjectGroup(props: { project: Project }): JSX.Element {
  const sessions = createMemo(() => hub.sessions.filter((session) => session.project_id === props.project.id));
  const bots = createMemo(() => {
    const used = new Set(sessions().map((session) => session.bot_id));
    return hub.bots.filter((bot) => used.has(bot.id));
  });
  const open = () => !isFolded(props.project.id);
  const unread = () => sessions().some((session) => session.unread);
  const start = () => {
    if (!open()) fold(props.project.id);
    setDialog({ kind: "session", project: props.project });
  };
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
          <Show when={!open() && unread()}>
            <span class="state-mark unread" title={t.side.unread} />
          </Show>
        </button>
        <IconButton icon="edit" label={t.side.editProject}
          onClick={() => setDialog({ kind: "project", project: props.project })} />
        <IconButton icon="plus" label={t.side.newSession} onClick={start} />
      </header>
      <Show when={open()}>
        <For each={bots()} fallback={<button class="project-start" type="button" onClick={start}>
          <Icon name="plus" />{t.side.newSession}
        </button>}>
          {(bot) => <BotGroup bot={bot} project={props.project} sessions={sessions()} />}
        </For>
      </Show>
    </section>
  );
}

function BotGroup(props: { bot: Bot; project: Project; sessions: Session[] }): JSX.Element {
  const mine = createMemo(() => props.sessions.filter((entry) => entry.bot_id === props.bot.id));
  const sessions = createMemo(() => lineage(mine().filter((entry) => !entry.archived)));
  const archived = createMemo(() =>
    mine()
      .filter((entry) => entry.archived)
      .sort((a, b) => b.updated_at - a.updated_at),
  );
  const group = () => `${props.project.id}:${props.bot.id}`;
  const open = () => !isFolded(group());
  const [shelf, setShelf] = createSignal(false);
  const start = () => setDialog({ kind: "session", bot: props.bot, project: props.project });
  return (
    <section class="bot">
      <header class="bot-head">
        <button type="button" class={{ "project-fold": true, open: open() }} onClick={() => fold(group())}
          aria-expanded={open() ? "true" : "false"}>
          <Icon name="chevron" />
          <Avatar index={props.bot.avatar} size={24} />
          <strong class="bot-name">{props.bot.name}</strong>
          <CliChip cli={props.bot.cli} />
          <Show when={!open() && mine().some((session) => session.unread)}><span class="state-mark unread" /></Show>
        </button>
          <IconButton icon="history" label={t.local.open}
            onClick={() => setDialog({ kind: "local", bot: props.bot, project: props.project })} />
        <IconButton icon="plus" label={t.side.newSession} onClick={start} />
      </header>
      <Show when={open()}>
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
