import { createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import { mac, touch } from "../lib/device";
import { captureDrag } from "../lib/drag";
import { delayText, relativeTime } from "../lib/format";
import { byId } from "../lib/list";
import type { Bot, Machine, Project, Session } from "../proto";
import { canAddBot, hub, orderProjects, setSession, targetOf, targetOfMachine, trash } from "../state/hub";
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

function lineage(sessions: Session[]): { order: Session[]; depths: Map<string, number> } {
  const ids = new Set(sessions.map((session) => session.id));
  const forks = new Map<string, Session[]>();
  const roots: Session[] = [];
  for (const session of sessions) {
    const source = session.forked_from;
    if (source && ids.has(source)) {
      const siblings = forks.get(source) ?? [];
      siblings.push(session);
      forks.set(source, siblings);
    } else roots.push(session);
  }
  const newest = new Map<string, number>();
  const stamp = (session: Session): number => {
    const at = Math.max(session.updated_at, ...(forks.get(session.id) ?? []).map(stamp));
    newest.set(session.id, at);
    return at;
  };
  roots.forEach(stamp);
  const newestFirst = (left: Session, right: Session) =>
    newest.get(right.id)! - newest.get(left.id)! || left.id.localeCompare(right.id);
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
          label={hub.projects.length ? t.side.newSession : t.side.newProject}
          onClick={() => {
            const project = byId(hub.projects, byId(hub.sessions, selected() ?? undefined)?.project_id) ?? hub.projects[0];
            setDialog(project ? { kind: "session", project } : { kind: "project", project: null });
          }}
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
      <button class="side-trash" type="button" onClick={() => setDialog({ kind: "trash" })}>
        <Icon name="trash" />{t.trash.title}<Show when={trash().length}><b>{trash().length}</b></Show>
      </button>
    </aside>
  );
}

function MachineGroup(props: { machine: Machine }): JSX.Element {
  const id = () => props.machine.id;
  const bots = createMemo(() => hub.bots.filter((bot) => bot.machine_id === id()));
  const harnesses = createMemo(() => [...new Set([...props.machine.clis, ...bots().map((bot) => bot.cli)])]);
  const projects = createMemo(() => hub.projects.filter((project) => project.machine_id === id()));
  const pinned = createMemo(() => {
    const ids = new Set(projects().map((project) => project.id));
    return hub.sessions.filter((session) => session.pinned && !session.archived && ids.has(session.project_id))
      .sort((left, right) => right.updated_at - left.updated_at || left.id.localeCompare(right.id));
  });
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
          <Show when={props.machine.online}><span class="online-thread" title={t.side.online} /></Show>
          <strong class="machine-name">{props.machine.name}</strong>
          <Show when={!props.machine.online}><span class="chip chip-off">{t.side.offline}</span></Show>
        </button>
        <button type="button" class="machine-shell" title={t.term.list(props.machine.name)}
          aria-expanded={list() ? "true" : "false"} onClick={toggle}>
          <Icon name="terminal" />{t.term.name}
          <Show when={running()?.length && content.daemons[id()] === "online"}><b>{running().length}</b></Show>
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
          <Show when={canAddBot(id())} fallback={<span class="muted">{t.join.dedicated}</span>}>
            <button type="button" onClick={() => setDialog({ kind: "bot", bot: null, machineId: id() })}>
              <Icon name="plus" />{t.side.newBot}
            </button>
          </Show>
          <button type="button" onClick={() => setDialog({ kind: "project", project: null, machineId: id() })}>
            <Icon name="folder" />{t.side.newProject}
          </button>
        </div>
        <For each={harnesses()}>{(cli) => {
          const key = () => `harness:${id()}:${cli}`;
          const members = createMemo(() => bots().filter((bot) => bot.cli === cli));
          const expanded = () => !!members().length && !isFolded(key());
          return (
            <section class="space-harness">
              <header>
                <button type="button" class={{ "project-fold": true, open: expanded() }}
                  disabled={!members().length} aria-expanded={expanded() ? "true" : "false"} onClick={() => fold(key())}>
                  <Icon name="chevron" /><strong>{t.cli[cli]}</strong><small>{members().length}</small>
                </button>
                <Show when={canAddBot(id()) && props.machine.clis.includes(cli)}>
                  <IconButton icon="plus" label={t.side.newBotIn(t.cli[cli])} onClick={() => {
                    if (isFolded(key())) fold(key());
                    setDialog({ kind: "bot", bot: null, machineId: id(), cli });
                  }} />
                </Show>
              </header>
              <Show when={expanded()}>
                <div class="space-bots">
                  <For each={members()}>{(bot) => (
                    <button type="button" title={t.side.editBot}
                      onClick={() => setDialog({ kind: "bot", bot, machineId: id() })}>
                      <Avatar index={bot.avatar} size={18} /><bdi>{bot.name}</bdi>
                      <Show when={bot.model && bot.model !== bot.name && !bot.name.endsWith(" · " + bot.model)}><small title={bot.model!}>{bot.model}</small></Show>
                      <Icon name="edit" />
                    </button>
                  )}</For>
                </div>
              </Show>
            </section>
          );
        }}</For>
        <Show when={pinned().length > 0}>
          <section class="space-pinned" aria-label={t.side.pinned}>
            <strong><Icon name="pin" />{t.side.pinned}</strong>
            <For each={pinned()} keyed={(entry) => entry.id}>
              {(session) => <SessionRow session={session()} depth={0} />}
            </For>
          </section>
        </Show>
        <For each={projects()}>{(project) => <ProjectGroup project={project} siblings={projects()} />}</For>
      </Show>
    </section>
  );
}

function ProjectGrip(props: { project: Project; siblings: Project[] }): JSX.Element {
  const label = touch ? t.trash.reorderTouch : t.trash.reorder;
  let target: HTMLElement | undefined;
  let frame = 0;
  const move = (to: number) => {
    const ids = props.siblings.map((project) => project.id);
    const from = ids.indexOf(props.project.id);
    if (from === to || from < 0 || to < 0 || to >= ids.length) return;
    ids.splice(to, 0, ...ids.splice(from, 1));
    orderProjects(props.project.machine_id, ids);
  };
  const clear = () => {
    cancelAnimationFrame(frame);
    target?.removeAttribute("data-drop");
    target = undefined;
  };
  onCleanup(clear);
  const drag = (button: HTMLElement, clientX: number, clientY: number) => {
    clear();
    const list = button.closest<HTMLElement>(".side-list");
    if (!list) return;
    const bounds = list.getBoundingClientRect();
    const speed = clientY < bounds.top + 32 ? -8 : clientY > bounds.bottom - 32 ? 8 : 0;
    if (speed) {
      list.scrollTop += speed;
      frame = requestAnimationFrame(() => drag(button, clientX, clientY));
    }
    const row = document.elementFromPoint(clientX, clientY)?.closest<HTMLElement>("[data-project]");
    if (!row || row.dataset.project === props.project.id) return;
    const index = props.siblings.findIndex((project) => project.id === row.dataset.project);
    if (index < 0) return;
    target = row;
    target.dataset.drop = index < props.siblings.indexOf(props.project) ? "before" : "after";
  };
  return (
    <button type="button" class="project-grip" title={label} aria-label={label}
      onKeyDown={(event) => {
        if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
        event.preventDefault();
        move(props.siblings.indexOf(props.project) + (event.key === "ArrowUp" ? -1 : 1));
      }}
      onPointerDown={(event) => {
        if (event.isPrimary) captureDrag(event.currentTarget, event, clear);
      }}
      onPointerMove={(event) => {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) drag(event.currentTarget, event.clientX, event.clientY);
      }}
      onPointerUp={(event) => {
        if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
        if (event.pointerType === "touch" || event.ctrlKey) {
          move(props.siblings.findIndex((project) => project.id === target?.dataset.project));
        }
        clear();
      }}
      onLostPointerCapture={clear} onPointerCancel={clear}>
      <Icon name="grip" />
    </button>
  );
}

function ProjectGroup(props: { project: Project; siblings: Project[] }): JSX.Element {
  const sessions = createMemo(() => hub.sessions.filter((session) =>
    session.project_id === props.project.id && !session.pinned));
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
    <section class="project" data-project={props.project.id}>
      <header class="project-head">
        <Show when={props.siblings.length > 1}><ProjectGrip project={props.project} siblings={props.siblings} /></Show>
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
  const acts = createMemo((): (MenuItem & { icon: IconName })[] => {
    const { id, pinned, archived } = props.session;
    const pin = {
      icon: "pin" as const,
      label: pinned ? t.side.unpin : t.side.pin,
      onSelect: () => setSession(id, { pinned: !pinned }),
    };
    return [
      ...(archived ? [] : [pin]),
      {
        icon: "archive",
        label: archived ? t.side.unarchive : t.side.archive,
        onSelect: () => setSession(id, { archived: !archived }),
      },
      { icon: "trash", label: t.chat.delete, danger: true, onSelect: () => removeSession(props.session) },
    ];
  });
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
        onPointerDown={() => {
          const target = targetOf(props.session.id);
          if (target) connectMachine(target);
        }}
        onClick={(event) =>
          event.ctrlKey || event.metaKey ? split(selected(), props.session.id) : select(props.session.id)
        }
      >
        <Show when={props.depth > 0}>
          <span class="row-elbow" title={forkTitle(props.session.forked_from ?? "")} />
        </Show>
        <StateMark state={props.session.state} unread={props.session.unread} />
        <span class="row-title">
          {props.session.title || t.side.untitled}
          <Show when={props.session.pinned}>
            <small>{byId(hub.projects, props.session.project_id)?.name} · {byId(hub.bots, props.session.bot_id)?.name}</small>
          </Show>
        </span>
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
      <span class="row-acts">
        <For each={acts()}>
          {(act) => (
            <button
              type="button"
              class={{ "row-act": true, danger: !!act.danger }}
              title={act.label}
              aria-label={act.label}
              onClick={act.onSelect}
            >
              <Icon name={act.icon} />
            </button>
          )}
        </For>
      </span>
      <Show when={menu()}>
        <MenuList items={acts()} within={() => row} onClose={() => setMenu(false)} />
      </Show>
    </div>
  );
}
