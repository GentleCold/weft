import {
  createEffect, createMemo, createProjection, createSignal, For, onCleanup, Show, untrack,
} from "solid-js";
import { Portal, type JSX } from "@solidjs/web";

import { directory, machinePins } from "../lib/directory";
import { mac, touch } from "../lib/device";
import { captureDrag } from "../lib/drag";
import { clockTime, relativeTime } from "../lib/format";
import { byId } from "../lib/list";
import { paneMotion } from "../lib/motion";
import { threadColor } from "../lib/patterns";
import type { Machine, Project, Session } from "../proto";
import { directoryLayer } from "../state/back";
import {
  archiveSession, archiving, deleteArchived, hub, orderMachines, orderProjects, pinSession, targetOf,
  projectOf, sessionOf,
} from "../state/hub";
import { connectMachine, content } from "../state/sessions";
import {
  allPanes, confirm, dialog, hasSessionWork, fold, isFolded, narrow, opened, pane, rail, restoreViewer, select,
  pinOrder, selected, setDialog, sidebarHidden, sizeSidebar, split, toggleSidebar,
} from "../state/ui";
import { appUpdate, behind } from "../state/update";
import { t } from "../strings";
import { projectName } from "../lib/names";
import { WindowRows } from "./WindowRows";
import { ProjectMark } from "./ProjectMark";
import { Switcher } from "./Switcher";
import { JoinCommand } from "./JoinCommand";
import {
  DragLine,
  Disclosure,
  Icon,
  type IconName,
  IconButton,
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
const firstUnread = (sessions: Session[]) => untrack(() => sessions.find((item) => item.unread));
const [locating, locate] = createSignal<string>();

export function Sidebar(props: { covered: boolean }): JSX.Element {
  // Build this index once. A title, unread mark or turn update leaves it intact.
  const groups = createMemo(() => {
    const sessions = hub.sessions;
    return untrack(() => directory(sessions));
  });
  const [scope, setScope] = createSignal<string>();
  const focus = createMemo(selected);
  const activeProject = createMemo(() => {
    const thread = sessionOf(focus());
    return thread && projectOf(thread);
  });
  // Browsing another machine must not replace the conversation.
  createEffect(() => [focus(), activeProject()?.machine_id] as const, ([, id]) => {
    if (id) setScope(id);
  });
  const machine = createMemo(() => byId(hub.machines, scope()) ?? hub.machines[0]);
  const projects = createMemo(() => hub.projects.filter((entry) => entry.machine_id === machine()?.id));
  const machineId = createMemo(() => machine()?.id ?? "");
  const [archive, setArchive] = createSignal(false);
  const [preview, setPreview] = createSignal<string>();
  const [fixed, setFixed] = createSignal(false);
  let side!: HTMLElement;
  let delay = 0;
  const cancelPreview = () => window.clearTimeout(delay);
  const clearPreview = () => {
    cancelPreview();
    setFixed(false);
    setPreview(undefined);
  };
  onCleanup(cancelPreview);
  const browsing = () => archive() && !!machineId();
  const archiveAction = () => browsing() ? t.side.returnThreads : t.side.archive;
  const [filter, setFilter] = createSignal("");
  let search!: HTMLInputElement;
  let foot!: HTMLElement;
  const leaveArchive = () => {
    setArchive(false);
    foot.querySelector("button")?.focus({ preventScroll: true });
  };
  createEffect(() => browsing() && machineId(), (id) => {
    setFilter("");
    if (!id) return;
    if (!touch) search.focus({ preventScroll: true });
    return directoryLayer(leaveArchive);
  });
  const sharing = () => dialog()?.kind === "shared";
  const toggleInbox = () => {
    clearPreview();
    setDialog(sharing() ? null : { kind: "shared" });
  };
  const pinGroup = () => "pins:" + machineId();
  const order = createMemo(() => pinOrder(machineId()));
  const pins = createMemo(() => machinePins(groups().pinned, projects(), order().ids()));
  const pinUnread = () => pins().find((session) => session.unread);
  const inPins = createMemo(() => pins().some((item) => item.id === focus()));
  const pinnedProjects = createMemo(() => new Set(pins().map((session) => session.project_id)));
  let pinList!: HTMLDivElement;
  const movePins = paneMotion(".row");
  createEffect(pins, () => movePins(pinList));
  const togglePin = (session: Session) => {
    const { id, pinned, project_id } = session;
    if (!pinSession(id, !pinned)) return;
    const ids = pins().map((s) => s.id).filter((other) => other !== id);
    order().save(pinned ? ids : [id, ...ids]);
    const destination = pinned ? project_id : pinGroup();
    if (!preview() && isFolded(destination)) fold(destination);
    // Keep a moved row mounted even when it lands outside the virtual window.
    locate(id);
    requestAnimationFrame(() => {
      if (locating() !== id) return;
      const root = side.querySelector(".rail-browser") ?? side;
      const row = root.querySelector<HTMLElement>(`[data-thread="${CSS.escape(id)}"]`);
      row?.scrollIntoView({ block: "nearest" });
      row?.querySelector<HTMLElement>(".row-main")?.focus({ preventScroll: true });
      if (row && matchMedia("(prefers-reduced-motion: no-preference)").matches) {
        row.animate([{ opacity: .45, translate: pinned ? "0 -8px" : "0 8px" }, { opacity: 1, translate: "0 0" }],
          { duration: 190, easing: "ease-out" });
      }
      locate(undefined);
    });
  };
  const unread = (project: Project) => {
    void hub.readRevision[project.id];
    return firstUnread(groups().projects.get(project.id) ?? []);
  };
  const unreadPins = createMemo(() => {
    const first = new Map<string, Session>();
    for (const item of groups().pinned) {
      if (!item.unread) continue;
      const id = projectOf(item)?.machine_id;
      if (id && !first.has(id)) first.set(id, item);
    }
    return first;
  });
  const attention = (machine: Machine) => {
    const pin = unreadPins().get(machine.id);
    if (pin) return pin;
    for (const entry of hub.projects) {
      if (entry.machine_id !== machine.id) continue;
      const item = unread(entry);
      if (item) return item;
    }
  };
  const elsewhere = createMemo(() => {
    for (const entry of hub.machines) {
      if (entry.id === machine()?.id) continue;
      const item = attention(entry);
      if (item) return item;
    }
  });
  const target = createMemo(() => {
    const id = preview();
    if (!rail() || !id || browsing()) return;
    if (id === pinGroup() ? pins().length : byId(projects(), id)) return id;
  });
  const backToList = () => {
    const trigger = side.querySelector<HTMLElement>(".rail-projects [aria-expanded=true]");
    clearPreview();
    trigger?.focus({ preventScroll: true });
  };
  createEffect(() => [machineId(), rail(), focus()] as const, clearPreview);
  createEffect(target, (id) => { if (!id) clearPreview(); });
  createEffect(() => fixed() && target(), (id) => id ? directoryLayer(backToList) : undefined);
  createEffect(() => rail() && (browsing() || !!target()), (open) => {
    if (!open) return;
    const outside = (event: Event) => {
      if (!(event.target instanceof Element) || side.contains(event.target) ||
          event.target.closest(".directory-menu")) return;
      clearPreview();
      if (touch) setArchive(false);
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside);
    };
  });
  function Shortcut(props: { id: string; name: string; current: boolean; unread?: Session; pins?: boolean }) {
    const showing = () => target() === props.id;
    return (
      <button type="button" aria-label={props.name} aria-current={props.current ? "true" : undefined}
        aria-expanded={showing() ? "true" : "false"} aria-pressed={showing() && fixed() ? "true" : "false"}
        onPointerEnter={(event) => {
          if (fixed() || browsing() || event.pointerType !== "mouse" || !matchMedia("(hover: hover)").matches) return;
          cancelPreview();
          delay = window.setTimeout(() => setPreview(props.id), 135);
        }}
        onPointerLeave={cancelPreview}
        onClick={(event) => {
          cancelPreview();
          if (showing() && fixed()) return clearPreview();
          setArchive(false);
          setPreview(props.id);
          setFixed(true);
          if (event.detail) event.currentTarget.focus({ preventScroll: true });
          else requestAnimationFrame(() =>
            (side.querySelector<HTMLElement>(".rail-browser .row-main") ??
              side.querySelector<HTMLElement>(".rail-browser button"))?.focus());
        }}>
        <Show when={!props.pins} fallback={<Icon name="pin" />}><ProjectMark id={props.id} /></Show>
        <span class="rail-label">{props.name.length > 8 ? props.name.split(/\s+/, 1)[0] : props.name}</span>
        <Show when={props.unread}>{(item) => <SessionMark session={item()} />}</Show>
      </button>
    );
  }
  return (
    <aside ref={side} class={{ side: true, rail: rail(), inspecting: !!target() || touch && browsing() }}
      inert={props.covered}
      onPointerLeave={() => { if (!fixed() && !side.querySelector(".row.pressed")) clearPreview(); }}
      onKeyDown={(event) => {
        if (target() && event.key === "Escape" && !event.defaultPrevented && !event.isComposing) {
          event.preventDefault();
          backToList();
        }
      }}>
      <Show when={!narrow() && !rail()}>
        <DragLine class="list-line" title={t.viewer.resize}
          edge={(line) => line.parentElement!.getBoundingClientRect().right}
          onMove={(line, position, keep) =>
            sizeSidebar(position - line.parentElement!.getBoundingClientRect().left, keep)}
          onReset={() => sizeSidebar(0, true)} />
      </Show>
      <Show when={rail()}>
        <nav class="project-rail" aria-label={t.side.projects}>
          <IconButton icon="sidebar" label={t.side.show} onClick={toggleSidebar} />
          <IconButton icon="search" label={t.search.open} onClick={() => setDialog({ kind: "search" })} />
          <IconButton icon="inbox" label={t.inbox.title} on={sharing()} onClick={toggleInbox} />
          <div class="rail-projects">
            <Show when={pins().length}>
              <Shortcut id={pinGroup()} name={t.side.pinned} current={inPins()} unread={pinUnread()} pins />
            </Show>
            <For each={projects()} keyed={(project) => project.id}>{(project) =>
              <Shortcut id={project().id} name={projectName(project())} unread={unread(project())}
                current={!inPins() && project().id === activeProject()?.id} />
            }</For>
          </div>
          <IconButton icon="sliders" label={t.side.settings} onClick={() => setDialog({ kind: "settings" })} />
        </nav>
      </Show>
      <div class={{ directory: true, browsing: browsing() || !!target() }} onKeyDown={(event) => {
        if (!browsing() || event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
        event.preventDefault();
        if (filter()) setFilter("");
        else leaveArchive();
      }}>
        <header class="side-head">
          <span class="not-narrow">
            <IconButton icon="sidebar" label={rail() ? t.side.show : t.side.hide} onClick={toggleSidebar} />
          </span>
          <Weave />
          <strong>Weft</strong>
          <Show when={hub.loaded && hub.status !== "online"}>
            <span class="side-status" role="status"
              title={hub.status === "suspended" ? t.link.resume : t.link.hubOffline}>
              {hub.status === "suspended" ? t.link.parked : t.link.hubRetrying}
            </span>
          </Show>
          <span class="grow" />
          <Show when={narrow() && hub.machines.some((m) => m.endpoint)}>
            <IconButton icon="terminal" label={t.term.name} onClick={() => setDialog({ kind: "terminal" })} />
          </Show>
          <Show when={narrow() && !selected() && opened().length}>
            <IconButton icon="tabs" label={t.viewer.open(opened().length)} onClick={restoreViewer} />
          </Show>
        </header>
        <Show when={browsing()} fallback={
          <div class="side-tools">
            <button type="button" class="side-search" aria-label={t.search.open}
              onClick={() => setDialog({ kind: "search" })}>
              <Icon name="search" />
              <span>{t.search.open}</span>
              <Show when={!touch}><kbd>{mac ? "⌘F" : "Ctrl F"}</kbd></Show>
            </button>
            <IconButton icon="inbox" caption={t.inbox.title} label={t.inbox.title}
              on={sharing()} onClick={toggleInbox} />
          </div>
        }>
          <label class="side-search archive-filter">
            <Icon name="search" />
            <input type="search" ref={search} value={filter()} placeholder={t.side.archiveSearch}
              aria-label={t.side.archiveSearch} onInput={(event) => setFilter(event.currentTarget.value)} />
          </label>
        </Show>
        <Show when={hub.loaded} fallback={<p class="hint">{t.link.connecting}</p>}>
          <Show when={machine()} fallback={<div class="hint"><p>{t.side.noMachines}</p><JoinCommand /></div>}>
            {(current) => <>
              <div class="machine-head">
                <Switcher label={t.side.switchMachine} trigger={<>
                  <MachineName machine={current()} />
                  <Show when={elsewhere()}>{(item) => <SessionMark session={item()} />}</Show>
                </>}>
                  {(dismiss) => <For each={hub.machines} keyed={(entry) => entry.id}>
                    {(entry) => <div class="switch-row machine-group" data-machine={entry().id}>
                      <button type="button" aria-current={entry().id === current().id ? "true" : undefined}
                        onClick={() => { setScope(entry().id); dismiss(); }}>
                        <MachineName machine={entry()} />
                        <Show when={attention(entry())}>{(item) => <SessionMark session={item()} />}</Show>
                      </button>
                      <Show when={hub.machines.length > 1}>
                        <GroupGrip kind="machine" id={entry().id} siblings={hub.machines} onOrder={orderMachines} />
                      </Show>
                    </div>}
                  </For>}
                </Switcher>
                <Show when={current().endpoint && !browsing()}>
                  <IconButton icon="addProject" label={t.side.newProject}
                    onClick={() => setDialog({ kind: "project", project: null, machineId: current().id })} />
                </Show>
              </div>
              <Show when={browsing() && machineId()} keyed>
                {(id) => <ArchiveList machineId={id} filter={filter()} />}
              </Show>
              <Show when={target()} keyed>
                {(id) => <RailList project={byId(projects(), id)} pins={pins()}
                  sessions={groups().projects.get(id) ?? []} registered={!!current().endpoint}
                  onBack={backToList} onChoose={clearPreview} onPin={togglePin} onOrder={(ids) => order().save(ids)} />}
              </Show>
              {/* Preserve both scroll roots behind the archive and project previews. */}
              <Show when={pins().length}>
                <section class="project pin-group" data-project={pinGroup()} aria-label={t.side.pinned}>
                  <header class="project-head">
                    <button type="button" class={{ "project-fold": true, open: !isFolded(pinGroup()) }}
                      aria-expanded={isFolded(pinGroup()) ? "false" : "true"} onClick={() => fold(pinGroup())}>
                      <Icon name="pin" />
                      <strong class="project-name">{t.side.pinned}</strong>
                      <Icon name="chevron" />
                      <Show when={isFolded(pinGroup()) && pinUnread()}>
                        {(item) => <SessionMark session={item()} />}
                      </Show>
                      <small>{pins().length}</small>
                    </button>
                  </header>
                  <Disclosure open={!isFolded(pinGroup())}>
                    <div class="side-list pin-list" ref={pinList}>
                      <SessionRows sessions={pins()} onPin={togglePin} onOrder={(ids) => order().save(ids)} />
                    </div>
                  </Disclosure>
                </section>
              </Show>
              <div class="side-list">
                <Show when={current().endpoint && !projects().length}>
                  <div class="empty-directory"><Icon name="folder" />{t.side.noProjects}</div>
                </Show>
                <For each={projects()} keyed={(entry) => entry.id}>
                  {(project) => <ProjectGroup registered={!!current().endpoint} project={project()}
                    siblings={projects()} sessions={groups().projects.get(project().id) ?? []}
                    hasPins={pinnedProjects().has(project().id)} onPin={togglePin} />}
                </For>
              </div>
            </>}
          </Show>
        </Show>
        <footer class="side-foot" ref={foot}>
          <Show when={machine()}>
            <IconButton icon={browsing() ? "back" : "archive"} caption={archiveAction()} label={archiveAction()}
              onClick={() => setArchive(!browsing())} />
          </Show>
          <IconButton icon="usage" caption={t.usage.title} label={t.usage.title}
            onClick={() => setDialog({ kind: "usage" })} />
          <IconButton icon="sliders" caption={t.side.settings} label={t.side.settings}
            mark={appUpdate() || behind().length > 0 ? t.update.mark : undefined}
            onClick={() => setDialog({ kind: "settings" })} />
        </footer>
      </div>
    </aside>
  );
}

/** Browse one project without changing the directory's order, folds or scroll. */
function RailList(props: {
  project?: Project; pins: Session[]; sessions: Session[]; registered: boolean;
  onBack(): void; onChoose(): void; onPin(session: Session): void; onOrder(ids: string[]): void;
}): JSX.Element {
  const threads = createMemo(() => {
    const project = props.project;
    if (!project) return { order: props.pins, depths: undefined };
    const rows = props.sessions;
    void hub.orderRevision[project.id];
    const { order, depths } = untrack(() => lineage(rows));
    return { order: [...props.pins.filter((s) => s.project_id === project.id), ...order], depths };
  });
  return (
    <section class="rail-browser project">
      <header class="project-head">
        <IconButton icon="back" label={t.side.allProjects} onClick={props.onBack} />
        <strong class="project-name">{props.project ? projectName(props.project) : t.side.pinned}</strong>
        <Show when={props.project && props.registered}>
          <IconButton icon="plus" label={t.side.newSession}
            onClick={() => setDialog({ kind: "session", project: props.project! })} />
        </Show>
      </header>
      <div class={{ "side-list": true, "pin-list": !props.project }}>
        <SessionRows sessions={threads().order} depths={threads().depths} onPin={props.onPin} onChoose={props.onChoose}
          onOrder={props.project ? undefined : props.onOrder} />
        <Show when={!threads().order.length}>
          <div class="empty-directory"><Icon name="conversation" />{t.side.noSessions}</div>
        </Show>
      </div>
    </section>
  );
}

function ArchiveList(props: { machineId: string; filter: string }): JSX.Element {
  const archived = createMemo(() =>
    hub.sessions.filter((s) => s.archived && projectOf(s)?.machine_id === props.machineId).sort(newestFirst));
  const results = createMemo(() => {
    const word = props.filter.trim().toLowerCase();
    return word ? archived().filter((s) =>
      [s.title || t.side.untitled, projectName(projectOf(s)!)].join(" ").toLowerCase().includes(word)) : archived();
  });
  return (
    <section class="archive-browser" aria-label={t.side.archive}>
      <h3><Icon name="archive" />{t.side.archived(results().length)}</h3>
      <div class="side-list">
        <Show when={results().length} fallback={
          <p class="hint">{archived().length ? t.side.archiveEmpty : t.side.noArchives}</p>
        }>
          <SessionRows sessions={results()} />
        </Show>
      </div>
    </section>
  );
}

function SessionMark(props: { session: Session }): JSX.Element {
  const waiting = () => props.session.question_seq !== undefined && props.session.state !== "error";
  return <StateMark state={waiting() ? "needs_input" : props.session.state}
    background={props.session.background} unread={props.session.unread} />;
}

function MachineName(props: { machine: Machine }): JSX.Element {
  return <>
    <Icon name="machine" />
    <strong class="machine-name">{props.machine.name}</strong>
    <Show when={props.machine.endpoint?.isolated}><Icon name="lock" /></Show>
    <span class={{ "machine-status": true, online: props.machine.online }}>
      {!props.machine.endpoint ? t.side.detached : props.machine.online ? t.side.connected : t.side.offline}
    </span>
  </>;
}

function GroupGrip(props: {
  kind: "machine" | "project" | "pin";
  id: string;
  siblings: { id: string }[];
  onOrder(ids: string[]): void;
}): JSX.Element {
  const label = props.kind === "pin"
    ? touch ? t.side.reorderPinTouch : t.side.reorderPin
    : props.kind === "machine"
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
    const list = button.closest<HTMLElement>(".side-list, .switch-list");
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
        event.stopPropagation();
        const button = event.currentTarget;
        const list = button.closest(".side-list, .switch-list");
        const selector = `[data-${props.kind}="${CSS.escape(props.id)}"] .project-grip`;
        move(indexOf(props.id) + (event.key === "ArrowUp" ? -1 : 1));
        requestAnimationFrame(() => {
          // Crossing a virtual group creates a new handle for the same thread.
          const grip = button.isConnected ? button : list?.querySelector<HTMLElement>(selector);
          if (document.activeElement === document.body) grip?.focus({ preventScroll: true });
          if (grip && document.activeElement === grip) grip.scrollIntoView({ block: "nearest" });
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

function ProjectGroup(props: {
  registered: boolean; project: Project; siblings: Project[]; sessions: Session[]; hasPins: boolean;
  onPin(session: Session): void;
}): JSX.Element {
  const active = createMemo(() => {
    const list = props.sessions;
    void hub.orderRevision[props.project.id];
    return untrack(() => lineage(list));
  });
  const open = () => !isFolded(props.project.id);
  const unread = () => {
    void hub.readRevision[props.project.id];
    return firstUnread(props.sessions);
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
          <Show when={!open() && unread()}>{(item) => <SessionMark session={item()} />}</Show>
        </button>
        <Show when={props.registered}>
          <IconButton icon="edit" label={t.side.editProject}
            onClick={() => setDialog({ kind: "project", project: props.project })} />
          <IconButton icon="plus" label={t.side.newSession} onClick={start} />
        </Show>
      </header>
      <Disclosure open={open()}>
        <SessionRows sessions={active().order} depths={active().depths} onPin={props.onPin} />
        <Show when={!props.hasPins && !props.sessions.length && props.registered}>
          <div class="empty-directory"><Icon name="conversation" />{t.side.noSessions}</div>
        </Show>
      </Disclosure>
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

type RowActions = {
  onChoose?: () => void;
  onPin?: (session: Session) => void;
  onOrder?: (ids: string[]) => void;
};

function SessionRows(props: RowActions & { sessions: Session[]; depths?: Map<string, number> }): JSX.Element {
  const rows = (sessions: () => Session[]) => (
    <For each={sessions()} keyed={(s) => s.id}>
      {(session) => <SessionRow session={session()} depth={props.depths?.get(session().id) ?? 0}
        onPin={props.onPin} onOrder={props.onOrder} onChoose={props.onChoose} siblings={props.sessions} />}
    </For>
  );
  const chosen = createMemo(() => {
    const id = locating() ?? selected();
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

/** A click shows the session in the pane the user is in; with Ctrl or
 *  Command held, in a new pane beside it. `depth` is how many forks lie
 *  between the session and the one its family began with: the row stands
 *  that far in, hung from the row it was copied from. */
function SessionRow(props: RowActions & { session: Session; depth: number; siblings: Session[] }): JSX.Element {
  const project = createMemo(() => projectOf(props.session));
  const origin = () => props.onOrder && project();
  const title = () => {
    const project = origin();
    const name = props.session.title || t.side.untitled;
    return project ? name + " · " + projectName(project) : name;
  };
  const current = () => !!paneSlots[props.session.id]?.current && dialog()?.kind !== "shared";
  // A long press, or the other mouse button, lists what the buttons do:
  // a finger has nothing to point with.
  const [menu, setMenu] = createSignal(false);
  let row!: HTMLDivElement;
  const slot = () => paneSlots[props.session.id]?.number ?? 0;
  // A pin, search result or pane switch may move the active row out of view.
  createEffect(() => current() && !props.session.archived && (!sidebarHidden() || rail()) &&
    (!narrow() || pane() === "list"), (active) => {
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
    const source = project();
    const pin = {
      icon: (pinned ? "unpin" : "pin") as IconName,
      label: pinned ? t.side.unpin : t.side.pin,
      onSelect: () => props.onPin?.(props.session),
    };
    return [
      ...(archived ? [] : [pin]),
      ...(!archived && source ? [{
        icon: "copy" as const, label: t.project.copyThread,
        onSelect: () => setDialog({ kind: "project", project: source, copyId: id }),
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
      data-thread={props.session.id}
      data-pin={props.onOrder ? props.session.id : undefined}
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
      <Show when={props.onOrder && props.siblings.length > 1}>
        <GroupGrip kind="pin" id={props.session.id} siblings={props.siblings} onOrder={props.onOrder!} />
      </Show>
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
          if (dialog()?.kind === "shared") setDialog(null);
          if (event.ctrlKey || event.metaKey) split(selected(), props.session.id);
          else select(props.session.id);
          props.onChoose?.();
        }}
      >
        <Show when={props.depth > 0}>
          <span class="row-elbow" title={forkTitle(props.session.forked_from ?? "")} />
        </Show>
        <span class="stitch" aria-hidden="true" style={{ color: threadColor(props.session.avatar) }}>
          <Icon name="thread" />
        </span>
        <span class="row-body">
          <span class="row-title" title={title()}>
            {props.session.title || t.side.untitled}
          </span>
          <Show when={props.session.pinned && !origin() && !props.session.archived}>
            <Icon name="pin" />
          </Show>
          <SessionMark session={props.session} />
          <small>
            <span class="row-source">
              <Show when={!content.views[props.session.id]?.deliveryError}
                fallback={<span class="problem" role="status">{t.chat.retryDelivery}</span>}>
                <Show when={!!props.session.archived && project()}>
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
                    <Show when={props.session.archived}>{t.cli[preset().cli]}</Show>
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
            <Show when={slot()} fallback={
              <Show when={origin()} fallback={<span class="row-time">{relativeTime(props.session.updated_at)}</span>}>
                {(project) => <span class="pin-origin">{projectName(project())}</span>}
              </Show>
            }>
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
        <For each={props.onPin ? acts().slice(0, 1) : acts()}>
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
        <Portal>
          <MenuList items={acts()} within={() => row} onClose={() => setMenu(false)}
            caption={touch && origin() ? title() : undefined} />
        </Portal>
      </Show>
    </div>
  );
}
