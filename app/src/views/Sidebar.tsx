import { createEffect, createMemo, createProjection, createSignal, For, onCleanup, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { mac, touch } from "../lib/device";
import { captureDrag } from "../lib/drag";
import { clockTime, relativeTime } from "../lib/format";
import { byId } from "../lib/list";
import type { Machine, Project, Session } from "../proto";
import {
  archiveSession, archiving, deleteArchived, hub, orderMachines, orderProjects, pinSession, targetOf, targetOfMachine,
  sessionOf,
} from "../state/hub";
import { connectMachine, content, retryMachine } from "../state/sessions";
import { newTerminal, resumeTerminal } from "../state/terminals";
import {
  allPanes, confirm, hasSessionWork, focusPane, fold, isFolded, narrow, opened, pane, rail, restoreViewer, select, selected, setDialog,
  sidebarHidden, sizeSidebar, split, toggleSidebar,
} from "../state/ui";
import { appUpdate, behind } from "../state/update";
import { t } from "../strings";
import { projectName, presetName } from "../lib/names";
import { WindowRows } from "./WindowRows";
import { Avatar, ProjectMark } from "./avatar";
import { JoinCommand } from "./JoinCommand";
import {
  Button,
  DragLine,
  Icon,
  type IconName,
  IconButton,
  Menu,
  type MenuItem,
  MenuList,
  StateMark,
  Weave,
} from "./ui";

function lineage(sessions: Session[]) {
  const newest = new Map(sessions.map((session) => [session.id, session.updated_at]));
  const forks = new Map<string, Session[]>();
  const roots: Session[] = [];
  for (const session of sessions) {
    const source = session.forked_from;
    if (source && newest.has(source)) {
      const siblings = forks.get(source);
      if (siblings) siblings.push(session);
      else forks.set(source, [session]);
    } else roots.push(session);
  }
  // Visit parents before their children, then pass the newest timestamp
  // back up each family without recursing through a long chain of forks.
  if (forks.size) {
    const family = roots.slice();
    for (const session of family) {
      const children = forks.get(session.id);
      if (children) for (const child of children) family.push(child);
    }
    for (let i = family.length - 1; i >= roots.length; i--) {
      const child = family[i];
      const parent = child.forked_from!;
      newest.set(parent, Math.max(newest.get(parent)!, newest.get(child.id)!));
    }
  }
  const oldestFirst = (left: Session, right: Session) =>
    newest.get(left.id)! - newest.get(right.id)! || right.id.localeCompare(left.id);
  const order: Session[] = [];
  const depths = new Map<string, number>();
  const stack = roots.sort(oldestFirst);
  while (stack.length) {
    const session = stack.pop()!;
    order.push(session);
    const children = forks.get(session.id);
    if (!children) continue;
    const depth = (depths.get(session.id) ?? 0) + 1;
    for (const child of children.sort(oldestFirst)) {
      depths.set(child.id, depth);
      stack.push(child);
    }
  }
  return { order, depths };
}

const newestFirst = (a: Session, b: Session) => b.updated_at - a.updated_at || a.id.localeCompare(b.id);
const hasUnread = (sessions: Session[]) => untrack(() => sessions.some((item) => item.unread));

export function Sidebar(props: { covered: boolean }): JSX.Element {
  const currentProject = createMemo(() => {
    const active = sessionOf(selected())?.project_id;
    const ready = (p: Project) => byId(hub.machines, p.machine_id)?.endpoint;
    const project = byId(hub.projects, active);
    return project && ready(project) ? project : hub.projects.find(ready);
  });
  // Build this index once. A title, unread mark or turn update leaves it intact.
  const groups = createMemo(() => {
    const sessions = hub.sessions;
    return untrack(() => {
      const map = new Map<string, Session[]>();
      for (const session of sessions) {
        const group = map.get(session.project_id);
        if (group) group.push(session);
        else map.set(session.project_id, [session]);
      }
      return map;
    });
  });
  const create = () => {
    const project = currentProject();
    setDialog(project ? { kind: "session", project } : { kind: "project", project: null });
  };
  return <>
    <Show when={rail()}>
      <nav class="work-rail" aria-label={t.side.show}>
        <span class="rail-brand"><Weave /></span>
        <IconButton icon="sidebar" label={t.side.show} onClick={toggleSidebar} />
        <IconButton icon="search" label={t.search.open} onClick={() => setDialog({ kind: "search" })} />
        <IconButton icon="plus" label={currentProject() ? t.side.newSession : t.side.newProject} onClick={create} />
        <div class="rail-panes">
          <For each={allPanes()}>{(id) => {
            const session = () => id ? sessionOf(id) : undefined;
            const name = () => {
              const row = session();
              if (!row) return id ? t.side.untitled : t.chat.newPane;
              return [row.title || t.side.untitled, t.state[row.state], row.unread && t.side.unread].filter(Boolean).join(" · ");
            };
            return <button type="button" class={{ current: selected() === id }} title={name()} aria-label={name()}
              aria-pressed={selected() === id ? "true" : "false"}
              onClick={() => {
                if (id) select(id);
                else { focusPane(null); toggleSidebar(); }
              }}>
              <Show when={session()} fallback={<Icon name="plus" />}>{(one) => <ThreadMark session={one()} />}</Show>
            </button>;
          }}</For>
        </div>
        <span class="grow" />
        <IconButton icon="usage" label={t.usage.title} onClick={() => setDialog({ kind: "usage" })} />
        <IconButton icon="sliders" label={t.side.settings} onClick={() => setDialog({ kind: "settings" })}
          mark={appUpdate() || behind().length > 0 ? t.update.mark : undefined} />
      </nav>
    </Show>
    <aside class="side" inert={props.covered}>
      <Show when={!narrow()}>
        <DragLine class="list-line" title={t.viewer.resize}
          edge={(line) => line.parentElement!.getBoundingClientRect().right}
          onMove={(line, position, keep) => sizeSidebar(position - line.parentElement!.getBoundingClientRect().left, keep)}
          onReset={() => sizeSidebar(0, true)} />
      </Show>
      <header class="side-head">
        <span class="not-narrow"><IconButton icon="sidebar" label={t.side.hide} onClick={toggleSidebar} /></span>
        <Weave />
        <strong>Weft</strong>
        <Show when={hub.loaded && hub.status !== "online"}>
          <span class="side-status" role="status" title={hub.status === "suspended" ? t.link.resume : t.link.hubOffline}>
            {hub.status === "suspended" ? t.link.parked : t.link.hubRetrying}
          </span>
        </Show>
        <span class="grow" />
        <Show when={narrow() && !selected() && opened().length}>
          <IconButton icon="tabs" label={t.viewer.open(opened().length)} onClick={restoreViewer} />
        </Show>
        <IconButton icon="usage" label={t.usage.title} onClick={() => setDialog({ kind: "usage" })} />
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
          <For each={hub.machines} keyed={(machine) => machine.id}>
            {(machine) => <MachineGroup machine={machine()} groups={groups()} />}
          </For>
        </Show>
      </div>
    </aside>
  </>;
}

function SessionMark(props: { session: Session }): JSX.Element {
  return <StateMark state={props.session.state} background={props.session.background} unread={props.session.unread}
    finished={props.session.updated_at > props.session.created_at || !!props.session.title} />;
}

function MachineGroup(props: { machine: Machine; groups: Map<string, Session[]> }): JSX.Element {
  const id = () => props.machine.id;
  const projects = createMemo(() => hub.projects.filter((project) => project.machine_id === id()));
  const sessions = createMemo(() => projects().flatMap((project) => props.groups.get(project.id) ?? []));
  const pins = createMemo(() => {
    const all = sessions();
    return untrack(() => all.filter((s) => s.pinned && !s.archived));
  });
  const pinned = createMemo(() => {
    const list = pins();
    if (list.length < 2) return list;
    for (const project of projects()) void hub.orderRevision[project.id];
    return untrack(() => list.slice().sort(newestFirst));
  });
  const unread = () => {
    for (const project of projects()) void hub.readRevision[project.id];
    return hasUnread(sessions());
  };
  const open = () => !isFolded(id());
  const [shells, setShells] = createSignal(false);
  const running = () => content.terminals[id()];
  const toggleShells = () => {
    const target = targetOfMachine(id());
    if (target && !shells()) connectMachine(target);
    setShells((held) => !held);
  };
  return (
    <section class="machine-group" data-machine={id()}>
      <header class="machine-head">
        <Show when={hub.machines.length > 1}>
          <GroupGrip kind="machine" id={id()} siblings={hub.machines} onOrder={orderMachines} />
        </Show>
        <button type="button" class={{ "project-fold": true, open: open() }} title={props.machine.name}
          aria-expanded={open() ? "true" : "false"} onClick={() => fold(id())}>
          <Icon name="machine" />
          <strong class="machine-name">{props.machine.name}</strong>
          <Show when={props.machine.endpoint?.isolated}><Icon name="lock" /></Show>
          <Icon name="chevron" />
          <Show when={!open() && unread()}>
            <span class="state-mark unread" title={t.side.unread} />
          </Show>
          <span class="grow" />
          <span class={{ "machine-status": true, online: props.machine.online }}>
            {!props.machine.endpoint ? t.side.detached : props.machine.online ? t.side.connected : t.side.offline}
          </span>
        </button>
      </header>
      <Show when={open()}>
        <Show when={props.machine.endpoint}>
        <div class="space-tools">
          <button type="button" title={t.side.agents} aria-label={t.side.agents}
            onClick={() => setDialog({ kind: "settings", machineId: id() })}>
            <Icon name="shuttle" />{t.side.presets}
          </button>
          <button type="button" title={t.term.list(props.machine.name)}
            aria-expanded={shells() ? "true" : "false"} onClick={toggleShells}>
            <Icon name="terminal" />{t.term.name}
            <Show when={running()?.length && content.daemons[id()] === "online"}><small>{running().length}</small></Show>
          </button>
          <button type="button" title={t.side.newProject} onClick={() => setDialog({ kind: "project", project: null, machineId: id() })}>
            <Icon name="addProject" />{t.side.newProject}
          </button>
        </div>
        <Show when={shells()}>
          <div class="shell-list">
            <div class="shell-actions">
              <button type="button" disabled={!props.machine.online} onClick={() => newTerminal(id())}>
                <Icon name="plus" />{t.term.home}
              </button>
              <Show when={projects().length && props.machine.online}>
                <Menu label={t.term.another} items={projects().map((project) => ({
                  label: t.term.project(projectName(project)), onSelect: () => newTerminal(id(), project.cwd),
                }))} />
              </Show>
            </div>
            <Show when={content.daemons[id()] === "online" && running()}
              fallback={<Show when={content.rejections[id()]}
                fallback={<p class="muted">{props.machine.online ? t.term.waiting : t.term.offline}</p>}>
                {(reason) => <p class="problem">{reason()} <button type="button"
                  onClick={() => retryMachine(targetOfMachine(id()))}>{t.link.reconnect}</button></p>}
              </Show>}>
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
        </Show>
        <Show when={pinned().length > 0}>
          <section class="space-pinned" aria-label={t.side.pinned}>
            <strong><Icon name="pin" />{t.side.pinned}</strong>
            <SessionRows sessions={pinned()} />
          </section>
        </Show>
        <For each={projects()} keyed={(entry) => entry.id}>
          {(project) => <ProjectGroup registered={!!props.machine.endpoint} project={project()} siblings={projects()} sessions={props.groups.get(project().id) ?? []} />}
        </For>
      </Show>
    </section>
  );
}

function GroupGrip(props: {
  kind: "machine" | "project";
  id: string;
  siblings: { id: string }[];
  onOrder(ids: string[]): void;
}): JSX.Element {
  const label = props.kind === "machine"
    ? touch ? t.side.reorderMachineTouch : t.side.reorderMachine
    : touch ? t.side.reorderTouch : t.side.reorder;
  let target: HTMLElement | undefined;
  let frame = 0;
  const indexOf = (id?: string) => props.siblings.findIndex((entry) => entry.id === id);
  const move = (to: number) => {
    const ids = props.siblings.map((entry) => entry.id);
    const from = ids.indexOf(props.id);
    if (from === to || from < 0 || to < 0 || to >= ids.length) return;
    ids.splice(to, 0, ...ids.splice(from, 1));
    props.onOrder(ids);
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
    const row = document.elementFromPoint(clientX, clientY)?.closest<HTMLElement>(`[data-${props.kind}]`);
    if (!row || row.dataset[props.kind] === props.id) return;
    const index = indexOf(row.dataset[props.kind]);
    if (index < 0) return;
    target = row;
    target.dataset.drop = index < indexOf(props.id) ? "before" : "after";
  };
  return (
    <button type="button" class="project-grip" title={label} aria-label={label}
      onKeyDown={(event) => {
        if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
        event.preventDefault();
        const button = event.currentTarget;
        move(indexOf(props.id) + (event.key === "ArrowUp" ? -1 : 1));
        requestAnimationFrame(() => {
          // Moving a keyed row can blur its grip on WebViews without moveBefore.
          if (document.activeElement === document.body) button.focus({ preventScroll: true });
          if (document.activeElement === button) button.scrollIntoView({ block: "nearest" });
        });
      }}
      onPointerDown={(event) => {
        if (event.isPrimary) captureDrag(event.currentTarget, event, clear);
      }}
      onPointerMove={(event) => {
        const button = event.currentTarget;
        if (button.hasPointerCapture(event.pointerId)) drag(button, event.clientX, event.clientY);
      }}
      onPointerUp={(event) => {
        if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
        move(indexOf(target?.dataset[props.kind]));
        clear();
      }}
      onLostPointerCapture={clear} onPointerCancel={clear}>
      <Icon name="grip" />
    </button>
  );
}

function ProjectGroup(props: { registered: boolean; project: Project; siblings: Project[]; sessions: Session[] }): JSX.Element {
  const sessions = createMemo(() => {
    const all = props.sessions;
    return untrack(() => all.filter((session) => !session.pinned));
  });
  const members = createMemo(() => {
    const all = sessions();
    return untrack(() => all.filter((entry) => !entry.archived));
  });
  const active = createMemo(() => {
    const list = members();
    void hub.orderRevision[props.project.id];
    return untrack(() => lineage(list));
  });
  const archived = createMemo(() => {
    const all = sessions();
    void hub.orderRevision[props.project.id];
    return untrack(() => all.filter((entry) => entry.archived).sort(newestFirst));
  });
  const [shelf, setShelf] = createSignal(false);
  const open = () => !isFolded(props.project.id);
  const unread = () => {
    void hub.readRevision[props.project.id];
    return hasUnread(sessions());
  };
  const start = () => {
    if (!open()) fold(props.project.id);
    setDialog({ kind: "session", project: props.project });
  };
  return (
    <section class="project" data-project={props.project.id}>
      <header class="project-head">
        <Show when={props.siblings.length > 1}>
          <GroupGrip kind="project" id={props.project.id} siblings={props.siblings}
            onOrder={(ids) => orderProjects(props.project.machine_id, ids)} />
        </Show>
        <button
          type="button"
          class={{ "project-fold": true, open: open() }}
          title={props.project.cwd}
          aria-expanded={open() ? "true" : "false"}
          onClick={() => fold(props.project.id)}
        >
          <ProjectMark id={props.project.id} />
          <strong class="project-name">{projectName(props.project)}</strong>
          <Icon name="chevron" />
          <Show when={props.project.general && projectName(props.project) !== t.project.general}>
            <small>{t.project.general}</small>
          </Show>
          <Show when={!open() && unread()}>
            <span class="state-mark unread" title={t.side.unread} />
          </Show>
        </button>
        <Show when={props.registered}>
          <IconButton icon="edit" label={t.side.editProject}
            onClick={() => setDialog({ kind: "project", project: props.project })} />
          <IconButton icon="plus" label={t.side.newSession} onClick={start} />
        </Show>
      </header>
      <Show when={open()}>
        <SessionRows sessions={active().order} depths={active().depths} />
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
            <SessionRows sessions={archived()} />
          </Show>
        </Show>
      </Show>
    </section>
  );
}

// Each row needs only its own tab. Dragging a divider or switching
// between two panes must leave the rest of a large sidebar untouched.
const paneSlots = createProjection(() => {
  const slots: Record<string, { current: boolean; number: number }> = {};
  const panes = allPanes();
  const active = selected();
  panes.forEach((id, i) => {
    if (id) slots[id] = { current: id === active, number: panes.length > 1 ? i + 1 : 0 };
  });
  return slots;
});

// Count the whole sidebar. Many short lists can cost more than one long list.
const largeSidebar = createMemo(() => hub.sessions.length > 160);

function SessionRows(props: { sessions: Session[]; depths?: Map<string, number> }): JSX.Element {
  const rows = (sessions: Session[]) => (
    <For each={sessions}>
      {(session) => <SessionRow session={session} depth={props.depths?.get(session.id) ?? 0} />}
    </For>
  );
  const chosen = createMemo(() => {
    const id = selected();
    const list = props.sessions;
    return id ? untrack(() => list.findIndex((session) => session.id === id)) : -1;
  });
  return <WindowRows items={props.sessions} chosen={chosen()} scroller=".side-list"
    grouped={largeSidebar()} render={rows} />;
}

/** What a fork's mark says: which session it began as a copy of, while that one exists. */
function forkTitle(sourceId: string): string {
  const source = sessionOf(sourceId);
  return source ? t.side.forkOf(source.title || t.side.untitled) : t.side.fork;
}

function ThreadMark(props: { session: Session }) {
  return <span class="thread-mark">
    <Avatar index={props.session.avatar} size={24} />
    <SessionMark session={props.session} />
  </span>;
}

/** A click shows the session in the pane the user is in; with Ctrl or
 *  Command held, in a new pane beside it. `depth` is how many forks lie
 *  between the session and the one its family began with: the row stands
 *  that far in, hung from the row it was copied from. Under the pointer the
 *  row's time gives way to the buttons that pin, archive and delete it. */
function SessionRow(props: { session: Session; depth: number }): JSX.Element {
  const current = () => !!paneSlots[props.session.id]?.current;
  // A long press, or the other mouse button, lists what the buttons do:
  // a finger has nothing to point with.
  const [menu, setMenu] = createSignal(false);
  let row!: HTMLDivElement;
  const slot = () => paneSlots[props.session.id]?.number ?? 0;
  // A pin, search result or pane switch may move the active row out of view.
  createEffect(() => current() && !sidebarHidden() && (!narrow() || pane() === "list"), (active) => {
    if (!active) return;
    const frame = requestAnimationFrame(() => row.scrollIntoView({ block: "nearest" }));
    return () => cancelAnimationFrame(frame);
  });
  let timer: number | undefined;
  let heldOpen = false;
  const cancelPress = () => window.clearTimeout(timer);
  onCleanup(cancelPress);
  const remove = async () => {
    const { id, archived, title } = props.session;
    if (!archived) return;
    const ask = t.side.deleteConfirm(title || t.side.untitled) + (hasSessionWork(id) ? t.side.unfinished : "");
    if (await confirm(ask, t.side.deleteArchived)) await deleteArchived(id, archived);
  };
  const acts = createMemo((): (MenuItem & { icon: IconName })[] => {
    const { id, pinned, archived } = props.session;
    const project = byId(hub.projects, props.session.project_id);
    const pin = {
      icon: "pin" as const,
      label: pinned ? t.side.unpin : t.side.pin,
      onSelect: () => pinSession(id, !pinned),
    };
    return [
      ...(archived ? [] : [pin]),
      ...(!archived && project ? [{
        icon: "copy" as const, label: t.project.copyThread,
        onSelect: () => setDialog({ kind: "project", project, copyId: id }),
      }] : []),
      {
        icon: archived ? "back" : "archive",
        label: archived ? t.side.unarchive : t.side.archive,
        disabled: archiving(id),
        onSelect: () => archiveSession(props.session),
      },
      ...(archived ? [{ icon: "trash" as const, label: t.side.deleteArchived, danger: true, onSelect: remove }] : []),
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
        beside: !current() && slot() > 0,
        unread: props.session.unread,
        forked: props.depth > 0,
        shelved: !!props.session.archived,
      }}
      style={{ "--depth": Math.min(props.depth, 5) }}
    >
      <button
        type="button"
        class="row-main"
        aria-current={current() ? "true" : undefined}
        aria-haspopup="menu"
        aria-expanded={menu() ? "true" : "false"}
        onPointerDown={(event) => {
          heldOpen = false;
          if (event.pointerType === "touch" && event.isPrimary) {
            cancelPress();
            timer = window.setTimeout(() => {
              heldOpen = true;
              setMenu(true);
            }, 480);
          }
          const target = targetOf(props.session.id);
          if (target) connectMachine(target);
        }}
        onPointerCancel={cancelPress} onPointerUp={cancelPress}
        onKeyDown={(event) => {
          if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
          event.preventDefault();
          setMenu(true);
        }}
        onClick={(event) => {
          if (heldOpen && event.detail) return;
          if (menu()) return setMenu(false);
          if (event.ctrlKey || event.metaKey) split(selected(), props.session.id);
          else select(props.session.id);
        }}
      >
        <Show when={props.depth > 0}>
          <span class="row-elbow" title={forkTitle(props.session.forked_from ?? "")} />
        </Show>
        <ThreadMark session={props.session} />
        <span class="row-body">
          <span class="row-title" title={props.session.title || t.side.untitled}>
            {props.session.title || t.side.untitled}
          </span>
          <small>
            <span class="row-source">
              <Show when={!content.views[props.session.id]?.deliveryError}
                fallback={<span class="problem" role="status">{t.chat.retryDelivery}</span>}>
                <Show when={props.session.pinned && byId(hub.projects, props.session.project_id)}>
                  {(project) => <>{projectName(project())} · </>}
                </Show>
                <Show when={byId(hub.presets, props.session.preset_id)}>
                  {(preset) => <>
                    <Show when={content.wakes[preset().machine_id]?.[props.session.id]}>
                      {(wake) => <span class="row-wake"
                        title={wake().at ? t.wake.next(clockTime(wake().at!)) : t.wake.paused}>
                        <Icon name="wake" />{wake().at ? clockTime(wake().at!) : t.wake.paused}
                      </span>}
                    </Show>
                    {presetName(preset())}
                  </>}
                </Show>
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
            <Show when={slot()} fallback={<span class="row-time">{relativeTime(props.session.updated_at)}</span>}>
              {(number) => <span class="pane-number mono" aria-label={t.side.paneNumber(number())}>{number()}</span>}
            </Show>
          </small>
        </span>
      </button>
      <button class="row-menu" type="button" aria-label={t.side.actions(props.session.title || t.side.untitled)}
        aria-haspopup="menu" aria-expanded={menu() ? "true" : "false"} onClick={() => setMenu(!menu())}>
        <Icon name="more" />
      </button>
      <span class="row-acts">
        <For each={acts()}>
          {(act) => (
            <button
              type="button"
              class={{ "row-act": true, danger: !!act.danger }}
              disabled={act.disabled}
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
