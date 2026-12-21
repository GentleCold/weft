import {
  createEffect, createMemo, createProjection, createSignal, For, onCleanup, Show, untrack,
} from "solid-js";
import { Portal, type JSX } from "@solidjs/web";

import { directory, lineage, orderedPins } from "../lib/directory";
import { mac, touch } from "../lib/device";
import { captureDrag } from "../lib/drag";
import { clockTime, relativeTime } from "../lib/format";
import { byId } from "../lib/list";
import { paneMotion } from "../lib/motion";
import { threadColor } from "../lib/patterns";
import { revealSelection, scrollStrip } from "../lib/strip";
import type { Machine, Project, Session } from "../proto";
import { directoryLayer } from "../state/back";
import {
  archiveSession, archiving, deleteArchived, hasUnread, hub, orderGroup, orderMachines, orderPins, orderThreads,
  pinSession, projectOf, sessionOf, targetOf, toggleUnread,
} from "../state/hub";
import { connectMachine, content } from "../state/sessions";
import {
  allPanes, confirm, dialog, hasSessionWork, fold, isFolded, narrow, opened, pane, rail, restoreViewer, select,
  selected, setDialog, sidebarHidden, sizeSidebar, split, toggleSidebar,
} from "../state/ui";
import { appUpdate, behind } from "../state/update";
import { t } from "../strings";
import { projectName } from "../lib/names";
import { WindowRows } from "./WindowRows";
import { ProjectMark } from "./ProjectMark";
import { JoinCommand } from "./JoinCommand";
import {
  activityLabel,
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

const newestFirst = (a: Session, b: Session) => b.updated_at - a.updated_at || a.id.localeCompare(b.id);
const firstUnread = (sessions: Session[]) => untrack(() => sessions.find(hasUnread));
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
  const [parked, park] = createSignal(false);
  let side!: HTMLElement;
  const toggle = () => {
    if (browsing() && !rail()) setArchive(false);
    // A pointer still over the toggle should not reopen a just-collapsed list.
    park(!rail() && side.matches(":hover"));
    toggleSidebar();
  };
  const browsing = () => archive() && !!machineId();
  const archiveAction = () => browsing() ? t.side.returnThreads : t.side.archive;
  const [filter, setFilter] = createSignal("");
  let search!: HTMLInputElement;
  let foot!: HTMLElement;
  const leaveArchive = () => {
    setArchive(false);
    foot.querySelector("button")?.focus({ preventScroll: true });
  };
  createEffect(() => browsing() && machineId(), (id, previous) => {
    setFilter("");
    if (!id) return;
    if (!previous && !touch) search.focus({ preventScroll: true });
    return directoryLayer(leaveArchive);
  });
  const sharing = () => dialog()?.kind === "shared";
  const toggleInbox = () => {
    setDialog(sharing() ? null : { kind: "shared" });
  };
  const pins = createMemo(() => orderedPins(groups().pinned, hub.projects, hub.machines));
  const reorderable = () => projects().length > 1 || pins().length > 1 ||
    hub.features.includes("thread_order") && projects().some((p) => (groups().projects.get(p.id)?.length ?? 0) > 1);
  const pinnedProjects = createMemo(() => new Set(pins().map((session) => session.project_id)));
  let revealed: { id: string; project?: string } | undefined;
  // Reveal selection changes once. Remounting the same row in another
  // virtual group during a reorder must not scroll away from the grip.
  createEffect(() => {
    if (browsing() || dialog()?.kind === "shared") return null;
    if (narrow() ? pane() !== "list" : sidebarHidden() && !rail()) return;
    const thread = sessionOf(focus());
    if (!thread || thread.archived) return;
    if (thread.pinned || (activeProject()?.machine_id === machineId() && !isFolded(thread.project_id))) {
      return { id: thread.id, project: thread.pinned ? undefined : thread.project_id };
    }
  }, (target) => {
    // The archive covers a mounted list. A machine change or fold removes the row.
    if (target === undefined) revealed = undefined;
    if (!target || revealed?.id === target.id && revealed.project === target.project) return;
    const { id } = target;
    const frame = requestAnimationFrame(() => {
      const row = side.querySelector(`.side-list [data-thread="${CSS.escape(id)}"]`);
      if (!row) return;
      revealed = target;
      row.scrollIntoView({ block: "nearest" });
    });
    return () => cancelAnimationFrame(frame);
  });
  const togglePin = (session: Session) => {
    const { id, pinned, project_id } = session;
    if (!pinSession(id, !pinned)) return;
    if (pinned) {
      setScope(projectOf(session)?.machine_id);
      if (isFolded(project_id)) fold(project_id);
    }
    // Keep a moved row mounted even when it lands outside the virtual window.
    locate(id);
    requestAnimationFrame(() => {
      if (locating() !== id) return;
      const row = side.querySelector<HTMLElement>(`[data-thread="${CSS.escape(id)}"]`);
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
      if (!hasUnread(item)) continue;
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
  return (
    <aside ref={side} class={{ side: true, rail: rail(), parked: parked() }} inert={props.covered}
      onPointerLeave={() => park(false)}>
      <Show when={!narrow() && !rail()}>
        <DragLine class="list-line" title={t.viewer.resize}
          edge={(line) => line.parentElement!.getBoundingClientRect().right}
          onMove={(line, position, keep) =>
            sizeSidebar(position - line.parentElement!.getBoundingClientRect().left, keep)}
          onReset={() => sizeSidebar(0, true)} />
      </Show>
      <div class={{ directory: true, browsing: browsing() }} onKeyDown={(event) => {
        if (!browsing() || event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
        event.preventDefault();
        if (filter()) setFilter("");
        else leaveArchive();
      }}>
        <header class="side-head">
          <span class="not-narrow" onPointerLeave={() => park(false)}>
            <IconButton icon="sidebar" label={rail() ? t.side.show : t.side.hide} onClick={toggle} />
          </span>
          <button type="button" class="loom-entry" aria-label={t.loom.open} title={t.loom.open}
            onClick={() => setDialog(dialog()?.kind === "loom" ? null : { kind: "loom" })}>
            <Weave /><strong>Weft</strong>
          </button>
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
            <IconButton icon="inbox" caption={t.inbox.title} label={t.inbox.title}
              on={sharing()} onClick={toggleInbox} />
            <button type="button" class="side-search" aria-label={t.search.open}
              onClick={() => setDialog({ kind: "search" })}>
              <Icon name="search" />
              <span>{t.search.open}</span>
              <Show when={!touch}><kbd>{mac ? "⌘F" : "Ctrl F"}</kbd></Show>
            </button>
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
                <MachineStrip current={current().id} select={setScope} attention={attention} />
                <Show when={current().endpoint && !browsing()}>
                  <IconButton icon="addProject" label={t.side.newProject}
                    onClick={() => setDialog({ kind: "project", project: null, machineId: current().id })} />
                </Show>
              </div>
              <Show when={browsing() && machineId()} keyed>
                {(id) => <ArchiveList machineId={id} filter={filter()} />}
              </Show>
              {/* Keep the directory mounted while viewing the archive. */}
              <div class={{ "side-list": true, reorderable: reorderable() }}>
                <Show when={pins().length}>
                  <PinnedThreads sessions={pins()} onPin={togglePin} onOpenPin={setScope} />
                </Show>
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

function activity(session: Session) {
  const waiting = session.question_seq !== undefined && session.state !== "error";
  const state = waiting ? "needs_input" as const : session.state;
  return { state, background: session.background, unread: hasUnread(session), manual: !!session.unread_mark };
}

function SessionMark(props: { session: Session }): JSX.Element {
  return <StateMark {...activity(props.session)} />;
}

function MachineStrip(props: {
  current: string;
  select(id: string): void;
  attention(machine: Machine): Session | undefined;
}): JSX.Element {
  let strip!: HTMLDivElement;
  const target = () => strip.querySelector<HTMLElement>(".machine-group:has(.project-grip:focus-visible)") ??
    strip.querySelector<HTMLElement>(".machine-group:has([aria-current])");
  // Revealing a clipped activity mark resizes the strip while the reader is scrolling.
  // Only a resize of the whole machine row should bring the selection back.
  const order = createMemo(() => hub.machines.map((machine) => machine.id));
  revealSelection(() => strip, target, () => [props.current, order()], () => strip.parentElement!);
  // Activity on a clipped tab must remain reachable without scrolling to discover it.
  const [clipped, setClipped] = createSignal(new Set<string>());
  createEffect(order, () => {
    const observer = new IntersectionObserver((changes) => {
      setClipped((previous) => {
        const ids = new Set(previous);
        for (const change of changes) {
          const id = (change.target as HTMLElement).dataset.machine!;
          if (change.intersectionRatio < .99) ids.add(id);
          else ids.delete(id);
        }
        return ids;
      });
    }, { root: strip, threshold: .99 });
    for (const group of strip.querySelectorAll("[data-machine]")) observer.observe(group);
    return () => observer.disconnect();
  });
  const outside = createMemo(() => {
    for (const machine of hub.machines) {
      if (machine.id === props.current || !clipped().has(machine.id)) continue;
      const session = props.attention(machine);
      if (session) return { machine, session };
    }
  });
  const reorder = (ids: string[]) => {
    // The initial scope can be implicit. Keep it when a different machine moves to the front.
    props.select(props.current);
    orderMachines(ids);
  };
  const selectAndFocus = (id: string) => {
    props.select(id);
    strip.querySelector<HTMLButtonElement>(`[data-machine="${CSS.escape(id)}"] .machine-tab`)?.focus();
  };
  const navigate = (event: KeyboardEvent, index: number) => {
    if (event.isComposing || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
    const last = hub.machines.length - 1;
    const next = event.key === "ArrowLeft" ? index - 1 : event.key === "ArrowRight" ? index + 1 :
      event.key === "Home" ? 0 : event.key === "End" ? last : undefined;
    if (next === undefined) return;
    event.preventDefault();
    const target = next < 0 ? last : next > last ? 0 : next;
    selectAndFocus(hub.machines[target].id);
  };
  return <>
    <div class="machine-strip" ref={strip} role="group" aria-label={t.side.switchMachine} onWheel={scrollStrip}>
      <For each={hub.machines} keyed={(entry) => entry.id}>
        {(entry, index) => {
          const status = () => !entry().endpoint ? t.side.detached : entry().online ? t.side.connected : t.side.offline;
          const unread = createMemo(() => entry().id === props.current ? undefined : props.attention(entry()));
          const title = () => {
            const item = unread();
            return [entry().name, status(), entry().endpoint?.isolated && t.settings.isolatedState,
              item && activityLabel(activity(item))].filter(Boolean).join(" · ");
          };
          return (
            <div class="machine-group" data-machine={entry().id}>
              <Show when={hub.machines.length > 1}>
                <GroupGrip kind="machine" id={entry().id} name={entry().name}
                  siblings={hub.machines} onOrder={reorder} />
              </Show>
              <button type="button" class="machine-tab" title={title()} aria-label={title()}
                aria-current={entry().id === props.current ? "true" : undefined} disabled={hub.machines.length === 1}
                onClick={() => props.select(entry().id)} onKeyDown={(event) => navigate(event, index())}>
                <Icon name="machine" />
                <strong class="machine-name">{entry().name}</strong>
                <span class={{ "machine-status": true, online: entry().online, detached: !entry().endpoint }}>
                  {status()}
                </span>
                <Show when={entry().endpoint?.isolated}><Icon name="lock" /></Show>
                <Show when={unread()}>{(item) => <SessionMark session={item()} />}</Show>
              </button>
            </div>
          );
        }}
      </For>
    </div>
    <Show when={outside()}>
      {(item) => <button type="button" class="icon-btn" title={item().machine.name}
        aria-label={[t.side.switchMachine, item().machine.name, activityLabel(activity(item().session))].join(" · ")}
        onClick={() => selectAndFocus(item().machine.id)}>
        <SessionMark session={item().session} />
      </button>}
    </Show>
  </>;
}

function GroupGrip(props: {
  kind: "machine" | "project" | "pin" | "thread";
  id: string;
  name: string;
  siblings: { id: string }[];
  branch?: ReturnType<typeof lineage>["branch"];
  onOrder(ids: string[]): void;
}): JSX.Element {
  const label = props.kind === "pin"
    ? touch ? t.side.reorderPinTouch : t.side.reorderPin
    : props.kind === "thread"
    ? touch ? t.side.reorderThreadTouch : t.side.reorderThread
    : props.kind === "machine"
    ? touch ? t.side.reorderMachineTouch : t.side.reorderMachine
    : touch ? t.side.reorderTouch : t.side.reorder;
  const horizontal = props.kind === "machine";
  const thread = props.kind === "pin" || props.kind === "thread";
  let handle!: HTMLButtonElement;
  let pointer: number | undefined;
  let target: { id: string; before: boolean; marker: HTMLElement } | undefined;
  let frame = 0;
  const indexOf = (id?: string) => props.siblings.findIndex((entry) => entry.id === id);
  const move = (neighbor: string | undefined, before: boolean) => {
    if (!neighbor) return;
    const ids = props.siblings.map((entry) => entry.id);
    const from = ids.indexOf(props.id);
    if (from < 0) return;
    // Activity can move the neighbor during a drag. Honor the edge the reader saw.
    ids.splice(from, 1);
    const at = ids.indexOf(neighbor);
    const to = before ? at : at + 1;
    if (at < 0 || to === from) return;
    ids.splice(to, 0, props.id);
    props.onOrder(ids);
  };
  const clearTarget = () => {
    cancelAnimationFrame(frame);
    target?.marker.removeAttribute("data-drop");
    target?.marker.removeAttribute("data-drop-family");
    target = undefined;
  };
  const clear = () => {
    clearTarget();
    handle.removeAttribute("data-moving");
    if (pointer !== undefined && thread && locating() === props.id) locate(undefined);
    pointer = undefined;
  };
  const cancel = (event: PointerEvent) => {
    if (pointer === event.pointerId) clear();
  };
  onCleanup(clear);
  const drag = (clientX: number, clientY: number) => {
    clearTarget();
    const list = handle.closest<HTMLElement>(".side-list, .machine-strip");
    if (!list) return;
    const bounds = list.getBoundingClientRect();
    const [point, start, end] = horizontal
      ? [clientX, bounds.left, bounds.right] : [clientY, bounds.top, bounds.bottom];
    const speed = point < start + 32 ? -8 : point > end - 32 ? 8 : 0;
    // Thread drags stay inside their project or the shared pin list.
    const group = thread ? handle.closest(".project") : null;
    const limit = group?.getBoundingClientRect();
    if (speed && (!limit || (speed > 0 ? limit.bottom > end : limit.top < start))) {
      const axis = horizontal ? "scrollLeft" : "scrollTop";
      const previous = list[axis];
      list[axis] += speed;
      if (list[axis] !== previous) frame = requestAnimationFrame(() => drag(clientX, clientY));
    }
    const row = document.elementFromPoint(clientX, clientY)?.closest<HTMLElement>(`[data-${props.kind}]`);
    const over = row?.dataset[props.kind];
    if (!row || !over) return;
    const branch = props.branch?.(props.id, over);
    const id = branch?.first ?? over;
    const index = indexOf(id);
    if (index < 0 || id === props.id) return;
    const before = index < indexOf(props.id);
    const edge = before ? id : branch?.last ?? id;
    let marker = row;
    // A large branch can end outside the viewport or the virtual window.
    if (edge !== over) {
      const boundary = list.querySelector<HTMLElement>(`[data-thread="${CSS.escape(edge)}"]`);
      const top = group?.querySelector(".project-head")?.getBoundingClientRect().bottom ?? start;
      if (!boundary || (before
        ? boundary.getBoundingClientRect().top < top : boundary.getBoundingClientRect().bottom > end)) {
        target = { id, before, marker: row };
        row.dataset.dropFamily = before ? t.side.beforeFamily : t.side.afterFamily;
        return;
      }
      marker = boundary;
    }
    target = { id, before, marker };
    marker.dataset.drop = before ? "before" : "after";
  };
  return (
    <button ref={handle} type="button" class="project-grip" title={label} aria-label={props.name + " · " + label}
      onKeyDown={(event) => {
        const back = horizontal ? "ArrowLeft" : "ArrowUp";
        if (event.key !== back && event.key !== (horizontal ? "ArrowRight" : "ArrowDown")) return;
        event.preventDefault();
        event.stopPropagation();
        const button = event.currentTarget;
        const list = button.closest(".side-list, .machine-strip");
        const id = props.id;
        const selector = `[data-${props.kind}="${CSS.escape(id)}"] .project-grip`;
        // The next sibling can be many screens away across a large fork family.
        if (thread) locate(id);
        const before = event.key === back;
        move(props.siblings[indexOf(id) + (before ? -1 : 1)]?.id, before);
        requestAnimationFrame(() => {
          // Crossing a virtual group creates a new handle for the same thread.
          const grip = button.isConnected ? button : list?.querySelector<HTMLElement>(selector);
          if (document.activeElement === document.body) grip?.focus({ preventScroll: true });
          const reveal = () => {
            if (grip && document.activeElement === grip) grip.scrollIntoView({ block: "nearest" });
          };
          reveal();
          // The first measurement includes the row's entrance translation.
          const motion = grip?.closest(".row")?.getAnimations();
          if (motion?.length) void Promise.allSettled(motion.map((a) => a.finished)).then(reveal);
          if (thread && locating() === id) locate(undefined);
        });
      }}
      onPointerDown={(event) => {
        if (pointer === undefined && event.isPrimary && captureDrag(handle, event, clear)) {
          pointer = event.pointerId;
          // A touch grip can hold pointer capture without receiving focus.
          if (thread) locate(props.id);
          handle.toggleAttribute("data-moving", true);
        }
      }}
      onPointerMove={(event) => {
        if (pointer === event.pointerId && handle.hasPointerCapture(pointer)) drag(event.clientX, event.clientY);
      }}
      onPointerUp={(event) => {
        if (pointer !== event.pointerId || !handle.hasPointerCapture(pointer)) return;
        if (target) move(target.id, target.before);
        clear();
      }}
      onLostPointerCapture={cancel} onPointerCancel={cancel}>
      <Icon name="grip" />
    </button>
  );
}

function ProjectGroup(props: {
  registered: boolean; project: Project; siblings: Project[]; sessions: Session[]; hasPins: boolean;
  onPin(session: Session): void;
}): JSX.Element {
  // Let activity wait until the grip is released. Moving it to another
  // virtual group would unmount the button that owns pointer capture.
  const activity = createMemo<number>((last = 0) => locating() ? last : hub.orderRevision[props.project.id] ?? 0);
  const active = createMemo(() => {
    const list = props.sessions;
    activity();
    const order = props.project.thread_order?.slice();
    return untrack(() => lineage(list, order));
  });
  let group!: HTMLElement;
  const move = paneMotion(".row");
  const open = () => !isFolded(props.project.id);
  createEffect(() => open() && active().order, () => move(group));
  const unread = () => {
    void hub.readRevision[props.project.id];
    return firstUnread(props.sessions);
  };
  const start = () => {
    if (!open()) fold(props.project.id);
    setDialog({ kind: "session", project: props.project });
  };
  return (
    <section ref={group} class="project" data-project={props.project.id}>
      <header class="project-head">
        <Show when={props.siblings.length > 1}>
          <GroupGrip kind="project" id={props.project.id} name={projectName(props.project)} siblings={props.siblings}
            onOrder={(ids) => orderGroup("order_projects", props.project.machine_id, ids)} />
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
        <SessionRows sessions={active().order} family={active()} onPin={props.onPin} />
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
  onPin?: (session: Session) => void;
  onOpenPin?: (machine: string) => void;
};

type ThreadRows = RowActions & { sessions: Session[]; family?: ReturnType<typeof lineage> };

function PinnedThreads(props: Required<RowActions> & { sessions: Session[] }): JSX.Element {
  let group!: HTMLElement;
  const move = paneMotion(".row");
  createEffect(() => props.sessions, () => move(group));
  return (
    <section class="project pin-list" ref={group} aria-label={t.side.pinned}>
      <SessionRows sessions={props.sessions} onPin={props.onPin} onOpenPin={props.onOpenPin} />
    </section>
  );
}

function SessionRows(props: ThreadRows): JSX.Element {
  const rows = (sessions: () => Session[]) => (
    <For each={sessions()} keyed={(s) => s.id}>
      {(session) => <SessionRow session={session()} family={props.family}
        onPin={props.onPin} onOpenPin={props.onOpenPin} sessions={props.sessions} />}
    </For>
  );
  const position = (id?: string | null) => {
    const list = props.sessions;
    return id ? untrack(() => list.findIndex((session) => session.id === id)) : -1;
  };
  const chosen = createMemo(() => position(selected()));
  const moving = createMemo(() => position(locating()));
  return <WindowRows items={props.sessions} chosen={chosen()} moving={moving()} scroller=".side-list"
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
function SessionRow(props: ThreadRows & { session: Session }): JSX.Element {
  const project = createMemo(() => projectOf(props.session));
  const origin = () => props.onOpenPin && project();
  const depth = () => props.family?.depths.get(props.session.id) ?? 0;
  const peers = () => props.onOpenPin ? props.sessions :
    hub.features.includes("thread_order") && props.family?.siblings(props.session);
  const machineName = () => hub.machines.length > 1 && byId(hub.machines, origin()?.machine_id)?.name;
  const title = () => {
    const project = origin();
    const name = props.session.title || t.side.untitled;
    return project ? [name, machineName(), projectName(project)].filter(Boolean).join(" · ") : name;
  };
  const current = () => !!paneSlots[props.session.id]?.current && dialog()?.kind !== "shared";
  // A long press, or the other mouse button, lists what the buttons do:
  // a finger has nothing to point with.
  const [menu, setMenu] = createSignal(false);
  let row!: HTMLDivElement;
  const slot = () => paneSlots[props.session.id]?.number ?? 0;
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
    const unread = hasUnread(props.session);
    const read = {
      icon: (unread ? "check" : "unread") as IconName,
      label: unread ? t.side.markRead : t.side.markUnread,
      onSelect: () => toggleUnread(props.session),
    };
    return [
      ...(archived ? [] : [pin, read]),
      ...(!archived && !pinned && source?.thread_order && hub.features.includes("thread_order") ? [{
        icon: "history" as const, label: t.side.resetThreadOrder,
        onSelect: () => orderThreads(source.id, null),
      }] : []),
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
      data-pin={props.onOpenPin ? props.session.id : undefined}
      onContextMenu={(event) => {
        event.preventDefault();
        setMenu(true);
      }}
      class={{
        row: true,
        pressed: menu(),
        current: current(),
        beside: !current() && slot() > 0,
        unread: hasUnread(props.session),
        forked: depth() > 0,
        shelved: !!props.session.archived,
      }}
      style={{ "--depth": Math.min(depth(), 5) }}
    >
      <Show when={peers()}>
        {(rows) => <Show when={rows().length > 1}>
          <GroupGrip kind={props.onOpenPin ? "pin" : "thread"} id={props.session.id} name={title()} siblings={rows()}
            branch={props.family?.branch}
            onOrder={(ids) => props.family
              ? orderThreads(props.session.project_id, props.family.reorder(rows(), ids))
              : orderPins(ids, props.sessions)} />
        </Show>}
      </Show>
      <button
        type="button"
        class="row-main"
        aria-label={title() + (hasUnread(props.session) ? " · " + t.side.unread : "")}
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
          // Reopening the already selected pin must also return to its machine.
          const source = origin();
          if (source) props.onOpenPin?.(source.machine_id);
          if (event.ctrlKey || event.metaKey) split(selected(), props.session.id);
          else select(props.session.id);
        }}
      >
        <Show when={depth() > 0}>
          <span class="row-elbow" title={forkTitle(props.session.forked_from ?? "")} />
        </Show>
        <span class="stitch" aria-hidden="true" style={{ color: threadColor(props.session.avatar) }}>
          <Icon name="thread" />
        </span>
        <span class="row-body">
          <span class="row-title" title={title()}>
            {props.session.title || t.side.untitled}
          </span>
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
            <Show when={depth() === 0 && props.session.forked_from}>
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
            <Show when={origin()} fallback={
              <Show when={!slot()}><span class="row-time">{relativeTime(props.session.updated_at)}</span></Show>
            }>
              {(project) => <Show when={machineName() || !slot()}>
                <span class={{ "pin-origin": true, "pin-machine": !!machineName() }} title={title()}>
                  {machineName() || projectName(project())}
                </span>
              </Show>}
            </Show>
            <Show when={slot()}>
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
