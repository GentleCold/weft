// A pane: one session, its items, live, and the composer under them. Panes
// stand side by side; the user is in one of them.

import { createEffect, createMemo, createSignal, For, Match, onSettled, Show, Switch, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { editBatches, type FileChange, threadEdits, visibleStep } from "../lib/changes";
import { touch } from "../lib/device";
import { branchLabel, clockTime, reasonOf, spanText } from "../lib/format";
import type { LinkStatus } from "../lib/link";
import { byId, lowerBound } from "../lib/list";
import { createLoad } from "../lib/load";
import { briefPath } from "../lib/paths";
import { firstStep, needsReply, startsTurn, type Run, STEP_PAGE, type StepPage, stepRuns } from "../lib/steps";
import type { ContextUsage, Session, TurnStats, Usage } from "../proto";
import { boundaries, followRuns, locations } from "../state/runs";
import { closeThreadPanel, openNote, openWakes, panelOf } from "../state/thread";
import { reading } from "../state/reading";
import { related } from "../state/related";
import { attach, insertText } from "../state/attachments";
import {
  archiveSession, archiving, confirmAccess, forkSession, hub, machineOf, markRead, missingMessages,
  renameSession, targetOf, sessionOf, threadRevision,
} from "../state/hub";
import {
  content, query, readTail, receivedThrough, retryMachine,
  rewind, rewindOccupied, synchronized, syncSession, unwatch, type ViewItem, watch,
} from "../state/sessions";
import {
  pinnedPreview, setPinnedPreview, narrow,
  opened,
  restoreViewer,
  viewerLayer,
  viewing,
  closePane,
  confirm,
  focusPane,
  fromPane, fromWorkplace,
  modal,
  looking,
  pane,
  paneCount,
  toggleSolo,
  selected,
  setPane,
  setDialog,
  setSought,
  sought,
  showPanel, panelTarget, split, switchRun,
} from "../state/ui";
import { paneMotion } from "../lib/motion";
import { t } from "../strings";
import { Zoom } from "./Zoom";
import { Composer } from "./Composer";
import { ContextMeter } from "./Context";
import { ItemView, StepsHead, ToolStack } from "./items";
import { ThreadChanges } from "./changes";
import { createPage } from "./page";
import { useWorkingCopy } from "./workingCopy";
import { Switcher } from "./Switcher";
import { WorkspaceBar } from "./WorkspaceBar";
import { ExcerptTools } from "./ExcerptTools";
import { ThreadNote } from "./ThreadNote";
import { Wakes } from "./Wakes";
import { TurnRail } from "./TurnRail";
import { Button, CopyMessage, Icon, IconButton, StateMark, BusyDots, ThreadFinish, ThreadLoader, Weave } from "./ui";

/** A pane and the session it shows, or none while it waits for one to be
 *  picked. A pane shows the same session for its whole life. `box` positions it within
 *  the visible part of the split tree. */
export function Chat(props: {
  session: string | null;
  box?: { x: number; y: number; w: number; h: number };
}): JSX.Element {
  const id = untrack(() => props.session);
  const session = createMemo(() => sessionOf(id));
  const focused = createMemo(() => selected() === id);
  let root!: HTMLElement;
  // Files dragged over a session are dropped into its next message.
  const [dropping, setDropping] = createSignal(false);
  const carried = (event: DragEvent) => (id && !session()?.archived && event.dataTransfer?.types.includes("Files") ? id : null);
  const onDragOver = (event: DragEvent) => {
    if (!carried(event)) return;
    event.preventDefault();
    setDropping(true);
  };
  const onDrop = (event: DragEvent) => {
    const into = carried(event);
    if (!into) return;
    // Capture before CodeMirror can also insert a text file as source.
    event.preventDefault();
    event.stopPropagation();
    setDropping(false);
    if (!root.querySelector(".composer-text[inert]")) attach(into, event.dataTransfer?.files);
  };
  onSettled(() => {
    root.addEventListener("drop", onDrop, true);
    return () => root.removeEventListener("drop", onDrop, true);
  });
  // The keyboard follows the user into the pane.
  createEffect(focused, (now) => {
    if (!now || touch || root.contains(document.activeElement)) return;
    root.querySelector<HTMLElement>(".composer-box:not([hidden]) .cm-content")?.focus();
  });
  return (
    <main
      ref={root}
      class={{ chat: true, focused: focused(), dropping: dropping() }}
      style={props.box && {
        "--x": props.box.x + "px", "--y": props.box.y + "px",
        "--w": props.box.w + "px", "--h": props.box.h + "px",
      }}
      onDragOver={onDragOver}
      onDragLeave={(event) => root.contains(event.relatedTarget as Node | null) || setDropping(false)}
      onPointerDown={() => focusPane(id)}
      onFocusIn={() => focusPane(id)}
    >
      <Show
        when={session()}
        fallback={
          <>
            {/* Beside other panes, a pane that waits has a bar like theirs. */}
            <Show when={paneCount() > 1}>
              <header class="chat-head">
                <div class="chat-title">
                  <strong>{t.chat.newPane}</strong>
                </div>
                <IconButton icon="close" label={t.chat.closePane} onClick={() => closePane(id)} />
              </header>
            </Show>
            <div class="chat-empty">
              <Weave />
              <strong>Weft</strong>
              <Show when={hub.loaded} fallback={<p>{t.link.connecting}</p>}>
                <p>{hub.machines.length ? t.chat.empty : t.chat.firstSteps}</p>
                <div class="start-actions">
                  <Show when={hub.machines.length} fallback={
                    <Button kind="primary" onClick={() => setDialog({ kind: "settings" })}>{t.side.settings}</Button>
                  }>
                    <Button kind="primary" onClick={() => {
                      const project = hub.projects.find((item) => byId(hub.machines, item.machine_id)?.online) ?? hub.projects[0];
                      setDialog(project ? { kind: "session", project } : { kind: "project", project: null });
                    }}><Icon name="plus" />{hub.projects.length ? t.side.newSession : t.side.newProject}</Button>
                    <Button onClick={() => setDialog({ kind: "search" })}><Icon name="search" />{t.search.open}</Button>
                  </Show>
                </div>
                <Show when={narrow()}><Button onClick={() => setPane("list")}>{t.side.home}</Button></Show>
              </Show>
            </div>
          </>
        }
      >
        {(current) => <SessionPane session={current()} focused={focused()} />}
      </Show>
    </main>
  );
}

/** Keep the duration beside the clock even when there are no token counts. */
function ReplyTime(props: { at: number; stats?: TurnStats }): JSX.Element {
  const duration = () => Math.max(0, props.stats?.elapsed_ms ?? 0);
  const completed = () => props.stats?.completed === true;
  return (
    <Show when={props.at || duration() || completed()}>
      <span class="reply-time">
        <span class={{ "reply-duration": true, completed: completed() }}
          title={completed() ? t.chat.completed : undefined}>
          <ThreadFinish complete={completed()} />
          <Show when={duration()}>{(ms) => (
            <time datetime={`PT${ms() / 1000}S`} aria-label={t.chat.took(spanText(ms()))}>{spanText(ms())}</time>
          )}</Show>
        </span>
        <Show when={props.at}>
          <time title={new Date(props.at).toLocaleString()}>{clockTime(props.at)}</time>
        </Show>
      </span>
    </Show>
  );
}

// The pane can unmount during a fork. Share its feedback on return and
// guard both entry points synchronously, before Solid publishes the change.
function forkFeedback() {
  // null while /fork looks up an earlier reply, undefined when idle.
  return { pending: createSignal<number | null>(), problem: createSignal("") };
}
const activeForks = new Map<string, ReturnType<typeof forkFeedback>>();

function SessionPane(props: { session: Session; focused: boolean }): JSX.Element {
  const id = untrack(() => props.session.id);
  const preset = createMemo(() => byId(hub.presets, props.session.preset_id));
  const machine = createMemo(() => machineOf(preset()));
  const view = () => content.views[id];
  const archived = () => !!props.session.archived;
  const contextOptions = (reading?: ContextUsage, usage?: Usage) =>
    setDialog({ kind: "context", thread: { ...props.session }, reading, usage });
  const daemon = (): LinkStatus => (machine() && content.daemons[machine()!.id]) || "connecting";
  const syncing = () => machine()?.online && (daemon() === "online" || daemon() === "connecting") && view()?.syncing;
  const opening = () => !view()?.loaded && !view()?.preview?.length && machine()?.online &&
    !view()?.syncError && !view()?.error && (daemon() === "connecting" || syncing());
  const progress = () => view()?.rewinding ? t.chat.rewinding :
    syncing() && (view()?.loaded || view()?.preview?.length) ? t.chat.syncing : undefined;

  // A cached machine id is enough to display local items. Only a current
  // Hub grant can start a tunnel. The pane outlives either connection.
  createEffect(
    () => ({
      id: machine()?.id, target: targetOf(id), blocked: archived() || props.session.needs_access !== false,
      route: {
        effort: props.session.effort, run_id: props.session.run_id,
        forked_from: props.session.forked_from, state: props.session.state,
      },
    }),
    ({ id: machineId, target, blocked, route }) => {
      if (machineId) untrack(() => watch(id, target ?? { machineId }, blocked, route));
    },
  );
  createEffect(() => props.session.id, (mounted) => () => unwatch(mounted));

  followRuns(id);
  const tab = () => panelOf(id)?.tab;
  createEffect(() => archived() && tab() === "wake", (hide) => { if (hide) closeThreadPanel(id); });
  const wake = () => content.wakes[machine()?.id ?? ""]?.[id];
  const close = () => {
    if (stack.querySelector(".thread-panel")?.contains(document.activeElement)) {
      stack.closest(".chat")?.querySelector<HTMLButtonElement>(
        ".chat-head > button[aria-pressed=true], .workspace-tools .icon-btn[aria-pressed=true]",
      )?.focus({ preventScroll: true });
    }
    closeThreadPanel(id);
  };
  const move = paneMotion(":scope > .thread-main");
  createEffect(tab, () => move(stack));
  const ThreadActions = () => <>
    <Show when={!archived()}>
      <IconButton icon="fresh" label={t.session.freshTitle} caption={t.session.fresh}
        onClick={() => setDialog({ kind: "fresh", thread: { ...props.session } })} />
    </Show>
    <IconButton icon="note" caption={t.thread.noteTab} showClose={!narrow()}
      label={t.thread.note} on={tab() === "note"}
      onClick={() => tab() === "note" ? close() : openNote(id)} />
  </>;
  const Wake = () => <IconButton icon="wake" caption={t.wake.tab} showClose={!narrow()}
      label={t.wake.title} on={tab() === "wake"}
      mark={wake() ? wake()?.at ? t.wake.next(clockTime(wake()!.at!)) : t.wake.count(wake()!.count) : undefined}
      onClick={() => tab() === "wake" ? close() : openWakes(id)} />;
  createEffect(() => !!tab() && props.focused, (visible) => {
    if (!visible) return;
    const escape = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      if (modal() || viewerLayer() || pane() !== "chat") return;
      e.preventDefault();
      close();
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  });
  const origins = createMemo(() => locations(id));
  const awaitingFirstPrompt = () => {
    const current = view();
    return current?.runId === props.session.run_id && !!current?.historyEnd &&
      current.historyEnd === current.start + current.items.length;
  };
  const starts = createMemo(() => boundaries(props.session, preset()?.cli ?? "claude"));
  const busy = () => view()?.state === "running" || view()?.state === "needs_input";
  // Git only affects the summary. Paging never waits for file status.
  // A child can keep updating earlier rows after the foreground stops.
  // Coalesce those revisions, but read a new result or rewind immediately.
  // A long turn can push even its prompt out of the live window.
  const clipped = () => !!view()?.start && !view().turns.length && !busy() && !view().syncing;
  const earlier = related(id, "edits", clipped);
  const editTurn = () => !clipped() || earlier.failed() ? null : earlier.loaded() ? earlier.turn() ?? null : undefined;
  const page = createPage(id, reveal, editTurn);
  const prefix = () => clipped() ? earlier.items() : undefined;
  const collectEdits = (older = prefix()) => readTail(id, (items) => {
    const start = view().turns.at(-1);
    const rows = start === undefined ? older?.concat(items) ?? [] : items.slice(start - view().start);
    return threadEdits(rows, origins().at, props.session.cwd);
  });
  type EditSnapshot = ReturnType<typeof threadEdits> & {
    rev: number; length: number; origin: ReturnType<typeof locations>; next: number;
    older: ReturnType<typeof prefix>;
  };
  const [due, setDue] = createSignal(0);
  const edits = createMemo<EditSnapshot | undefined>((previous) => {
    const current = view();
    if (!current?.loaded || busy() || !current.items.length) return;
    // Replay keeps the last complete transcript on screen, including its file rows.
    if (current.syncing) return previous;
    const rev = current.rev;
    const length = current.items.length;
    const origin = origins();
    const older = prefix();
    if (previous?.origin === origin && previous.older === older && length >= previous.length) {
      if (rev === previous.rev || performance.now() < previous.next && due() < previous.next) return previous;
    }
    return { ...collectEdits(older), rev, length, origin, older, next: performance.now() + 200 };
  });
  createEffect(() => {
    const snapshot = edits();
    if (snapshot && !view().syncing && snapshot.rev !== view().rev) return snapshot.next;
  }, (next) => {
    if (!next) return;
    const timer = window.setTimeout(() => setDue(next), Math.max(0, next - performance.now()));
    return () => window.clearTimeout(timer);
  });
  // Reuse a check for new patches to the same files. Starting a turn
  // invalidates the result even when the names are identical.
  const batch = createMemo(() => {
    // An intermediate tail-only list can consume a saved file position
    // before the page containing that file has arrived.
    if (editTurn() === undefined) return;
    const paths = edits()?.paths;
    if (!paths?.length) return;
    const turn = view().turns.length ? undefined : earlier.turn();
    const run = props.session.run_id;
    return { paths, run, turn, key: JSON.stringify([run, turn, paths]) };
  }, { equals: (a, b) => a?.key === b?.key });
  const outside = createLoad(async (_, signal) => {
    const request = batch()!;
    const allowed = new Map<number, Set<string>>();
    // Use the Git rules of each original checkout, even if the new
    // workspace is not a repo. A removed checkout cannot hide newer edits.
    for (const [end, files] of request.paths) {
      const found = new Set<string>();
      for (const paths of editBatches(files)) {
        try {
          const result = await query(id, {
            kind: "outside_git", end: end || undefined, paths,
          }, "outside_git", signal);
          for (const path of result.paths) found.add(path);
        } catch (error) {
          if (!end || signal.aborted) throw error;
          break;
        }
      }
      allowed.set(end, found);
    }
    if (request === batch()) page.preserve(earlier.more());
    return { request, allowed };
  });
  useWorkingCopy(id, outside, { active: () => !!batch() && !view().syncing, history: true, key: () => batch()!.key });
  const filterFailed = () => !!batch() && !view().syncing && !!outside.problem();
  const allowed = createMemo(() => {
    const result = outside.data();
    if (result && result.request === batch()) return result.allowed;
  });
  const changes = createMemo<FileChange[]>((previous) => {
    const files = allowed();
    const current = edits();
    if (current && files) return untrack(() => current.changes(files));
    // Keep the measured rows until the new Git result can replace them
    // in one frame. Only the same clipped turn may reuse this list.
    const prior = outside.data()?.request;
    const next = batch();
    return prior?.turn && prior.turn === next?.turn && prior.run === next.run ? previous ?? [] : [];
  });
  const staleFiles = () => !allowed() || clipped() && earlier.stale();
  // A click can land between a tool replacement and the next batched read.
  // Earlier rows have their own revision, so resolve the selected path
  // against the current verified snapshot even if the live tail is unchanged.
  const latestFile = (file: FileChange) => {
    if (staleFiles()) return;
    const current = edits()?.rev === view().rev ? changes() : collectEdits().changes(allowed()!);
    return current.find((one) => one.path === file.path);
  };
  // A saved file position takes the reader back to the last page.
  const summaryId = () => {
    const last = view()?.turns.at(-1);
    if (busy() || !changes().length) return;
    if (last !== undefined) return page.answer(last) && page.item(last)?.id;
    return earlier.turn() ?? view()?.items.at(-1)?.id;
  };
  const [covered, setCovered] = createSignal(false);
  let stack!: HTMLDivElement;
  createEffect(() => !!tab(), (open) => {
    if (!open) { setCovered(false); return; }
    const watch = new ResizeObserver(() => setCovered(getComputedStyle(list).visibility === "hidden"));
    watch.observe(stack);
    return () => watch.disconnect();
  });
  let list!: HTMLDivElement;
  // Keep the reader on a step or a long message while it unfolds.
  const onClick = (event: MouseEvent) => {
    const head = (event.target as Element).closest(".fold-head, .steps-head, .steps-page, .paged-message .link");
    if (!head) return;
    const item = head.closest<HTMLElement>(".item[data-ord]");
    if (item) freezeRun(Number(item.dataset.ord));
    page.hold();
    requestAnimationFrame(() => requestAnimationFrame(page.onScroll));
  };
  onSettled(() => page.watch(list));

  // Leave token-by-token tracking to the visible items.
  const scan = <T,>(items: ViewItem[], project: (items: ViewItem[]) => T) => untrack(() => project(items));
  const visible = createMemo(() => scan(page.shown(), (items) => items.filter(visibleStep)));

  // Keep one summary per visible turn. Follow only a live detail page.
  const runs = createMemo(() => {
    const parts = page.parts();
    return scan(visible(), (items) => stepRuns(items, parts));
  });
  const facts = createMemo(() => scan(page.shown(), (items) => {
    const result = new Map<number, NonNullable<ReturnType<typeof page.facts>>>();
    for (const item of items) {
      if (item.parent || item.body.kind !== "agent" || !item.body.done) continue;
      const reply = page.facts(item.ord);
      if (reply) result.set(item.ord, reply);
    }
    return result;
  }));
  // What sub-agents said and did, shown inside the calls that started them.
  const inside = createMemo(page.children);
  const madeIn = (parent: string) => inside()?.(parent);
  const lastOwn = createMemo(() => {
    if (!page.attached()) return -1;
    const parts = page.parts();
    return scan(visible(), (items) => {
      for (let at = items.length - 1; at >= 0; at--) {
        const item = items[at];
        if (!item.parent) return parts.get(item.ord)?.end ?? item.ord;
      }
      return -1;
    });
  });
  const saved = reading(id);
  const [toggled, setToggled] = createSignal(saved.steps);
  const [frozen, setFrozen] = createSignal(saved.frozen);
  const unfreeze = () => {
    saved.frozen = undefined;
    setFrozen(undefined);
  };
  const latest = () => {
    if (sought()?.sessionId === id) setSought(null);
    unfreeze();
    page.toEnd();
  };
  const showSteps = (run: Run, position: StepPage) => {
    const key = run.id;
    page.hold();
    if (saved.frozen?.id === key) unfreeze();
    saved.steps = new Map(saved.steps).set(key, position);
    setToggled(saved.steps);
  };
  function reveal(ord: number, parents: ViewItem[]) {
    const run = runs().get(ord);
    if (run) showSteps(run, Math.max(0, lowerBound(run.positions, ord) - 4));
    for (const parent of parents) {
      const positions = madeIn(parent.id)?.positions;
      if (!positions) return;
      const index = lowerBound(positions, ord);
      if (positions[index] !== ord) return;
      saved.show(parent.id, true, { id: page.item(ord).id, offset: Math.min(4, index) });
      ord = parent.ord;
    }
  }
  const [notFound, setNotFound] = createSignal(false);
  let locating: string | undefined;
  // A message the user asked for, once the session is here: brought to the
  // upper part of the list and marked for a moment.
  createEffect(
    () => {
      const target = sought();
      if (target?.sessionId !== id || !view()?.loaded) return;
      return { itemId: target.itemId, rev: view().rev, ready: synchronized(id) };
    },
    (target) => {
      if (!target) return;
      const frame = requestAnimationFrame(async () => {
        const { itemId } = target;
        if (sought()?.sessionId !== id || sought()?.itemId !== itemId) return;
        setNotFound(false);
        if (page.position(itemId) === undefined && target.ready) {
          if (locating === itemId) return;
          locating = itemId;
          const found = await page.seek(itemId, undefined, () => sought()?.sessionId === id && sought()?.itemId === itemId);
          if (locating === itemId) locating = undefined;
          if (found === undefined || !list.isConnected || sought()?.sessionId !== id || sought()?.itemId !== itemId) return;
        }
        const shown = page.bring(itemId, (found) => {
          setSought(null);
          const top = found.getBoundingClientRect().top - list.getBoundingClientRect().top;
          list.scrollTop += top - list.clientHeight * 0.2;
          found.classList.add("sought");
          window.setTimeout(() => found.classList.remove("sought"), 2200);
        }, reveal);
        if (!shown && target.ready && synchronized(id)) {
          setSought(null);
          setNotFound(true);
        }
      });
      return () => cancelAnimationFrame(frame);
    },
  );

  const [following, setFollowing] = createSignal(!saved.anchor);
  const expanded = createMemo(() => {
    const override = toggled();
    const live = following() && view()?.state === "running" ? lastOwn() : -1;
    const paused = frozen();
    return (run: Run) => firstStep(run.positions.length, paused?.id === run.id ? paused.first :
      override.get(run.id) ?? (run.end === live ? "latest" : "closed"));
  });
  // Pin the visible range as soon as someone reads an older step. New
  // output must not unmount an expanded tool, even at a page boundary.
  const freezeRun = (ord: number) => {
    const run = runs().get(ord);
    if (!run) return;
    const first = expanded()(run);
    if (first >= 0 && typeof saved.steps.get(run.id) !== "number" && saved.frozen?.id !== run.id) {
      saved.frozen = { id: run.id, first };
      setFrozen(saved.frozen);
    }
  };
  createEffect(page.away, (away) => {
    // Freeze the open steps before disabling automatic expansion. A later
    // tool can otherwise reopen a whole group above the visible message.
    if (away) untrack(() => freezeRun(lastOwn()));
    setFollowing(!away);
  });
  const inPage = ({ positions }: Run, ord: number, first: number) =>
    first >= 0 && positions[first] <= ord && ord <= (positions[first + STEP_PAGE - 1] ?? Infinity);
  const grouped = (run: Run) => run.start !== run.end || !run.positions.length;
  // Fast calls can arrive already complete. Keep their stack in the status
  // line between calls, and leave inspectable steps in the transcript.
  const liveRun = createMemo(() => {
    const run = runs().current;
    if (run && !run.positions.length && page.attached() && view()?.state === "running") return run;
  });
  const activity = createMemo(() => {
    const tools = page.toolActivity();
    return tools?.call || liveRun() ? tools : undefined;
  });
  const runFrom = (ord: number) => {
    const run = runs().get(ord);
    if (run?.start === ord && grouped(run) && run !== liveRun()) return run;
  };
  const folded = (ord: number) => {
    const run = runs().get(ord);
    if (!run || !grouped(run)) return undefined;
    return inPage(run, ord, expanded()(run)) ? "in" : "away";
  };

  // All unresolved forms have a single keyed home. An older history page
  // cannot hide a new question or remount its inputs while someone types.
  const queued = createMemo(() => new Set(view()?.queue.map((q) => q.reply?.question)));
  const openRequests = createMemo(() => {
    const current = view();
    if (!current) return [];
    return current.attention ?? current.unanswered.map((ord) => current.items[ord - current.start])
      .filter((item) => item && !queued().has(item.id));
  });
  // A pane can be visible with an old page, stale cache or disconnected
  // machine. Acknowledge only the actual question or last rendered reply.
  createEffect(
    () => {
      const current = view();
      if (!props.session.unread || covered() || !looking(id) || hub.status !== "online" || !machine()?.online ||
          daemon() !== "online" || !current || !synchronized(id)) return;
      const version = props.session.question_seq;
      const question = version === undefined ? undefined : openRequests().find((item) => item.seq === version)?.id;
      if (version !== undefined) {
        // An optional question can scroll past while work continues.
        // Its notice lasts until an answer, dismissal or a new turn.
        if (!question || props.session.state !== "needs_input" || current.blocking !== version) return;
      } else if (props.session.state === "running" || props.session.state === "needs_input" ||
          !page.attached() || current.state !== props.session.state || !receivedThrough(id, props.session.notice_seq)) return;
      const target = question ?? page.lastReply();
      // The last reply can belong to retained history joined to the live tail.
      const at = target && page.position(target);
      const row = typeof at === "number" ? page.item(at) : undefined;
      if (target && !question && row?.id !== target) return;
      const body = row?.body;
      if (body?.kind === "agent" && !body.done) return;
      const source = row?.source_bytes ? saved.sourceEnd[0]() : undefined;
      if (row?.source_bytes && (source?.id !== row.id || source.seq !== row.seq)) return;
      return { notice: props.session.notice ?? null, target, source, end: body?.kind === "agent",
        rev: current.rev, expanded: expanded() };
    },
    (read) => {
      if (!read) return;
      let observer: IntersectionObserver | undefined;
      let waiting: (() => void) | undefined;
      const frame = requestAnimationFrame(() => {
        const line = read.target
          ? list.querySelector<HTMLElement>('[data-id="' + CSS.escape(read.target) + '"]')
          : Array.from(list.querySelectorAll<HTMLElement>(".chat-column > :is(.item, .steps-head)")).at(-1);
        if (!line) return;
        const footer = line.nextElementSibling;
        // Seeing the first line of a long answer does not mean it has been read.
        const last = read.end && footer?.matches(".reply-actions") ? footer : line;
        const threshold = Math.min(1, 12 / Math.max(1, last.clientHeight));
        const rendering = () => read.end && line.querySelector('.md[aria-busy="true"]');
        observer = new IntersectionObserver(([entry]) => {
          if (observer && entry.isIntersecting && entry.intersectionRatio >= threshold && looking(id) &&
              (!read.source || saved.sourceEnd[0]() === read.source) &&
              !rendering() && getComputedStyle(last).visibility === "visible" &&
              view()?.rev === read.rev && synchronized(id)) markRead(id, read.notice);
        }, { root: list, threshold });
        const message = rendering();
        if (message) {
          const observe = () => observer?.observe(last);
          message.addEventListener("prose-ready", observe, { once: true });
          waiting = () => message.removeEventListener("prose-ready", observe);
        } else observer.observe(last);
      });
      return () => {
        cancelAnimationFrame(frame);
        observer?.disconnect();
        observer = undefined;
        waiting?.();
      };
    },
  );
  // Never mount hundreds of hidden tool renderers for a collapsed turn.
  const rows = createMemo(() => {
    // Queue and controls arrive separately. Keep the keyed form until controls retire it.
    const answered = new Set(queued());
    if (answered.size) for (const request of openRequests()) answered.delete(request.id);
    const parts = page.parts();
    const steps = runs();
    const open = expanded();
    const agents = page.attached() ? page.activeAgents() : [];
    const moving = new Set(agents.map((agent) => agent.ord));
    return scan(visible(), (items) => {
      const rows: ViewItem[] = [];
      for (const item of items) {
        if (moving.has(item.ord)) continue;
        if (needsReply(item)) {
          if (answered.has(item.id)) rows.push(item);
          continue;
        }
        if (!parts.has(item.ord)) {
          rows.push(item);
          continue;
        }
        const run = steps.get(item.ord);
        if (run?.start !== item.ord) continue;
        rows.push(item);
        const first = open(run);
        if (first < 0) continue;
        for (const ord of run.positions.slice(first, first + STEP_PAGE)) {
          if (ord !== item.ord) rows.push(page.item(ord));
        }
      }
      // Move the original rows so an expanded card keeps its identity.
      return rows.concat(agents);
    });
  });
  const [questionVisible, setQuestionVisible] = createSignal(false);
  createEffect(() => openRequests().length === 1 && openRequests()[0].id, (only) => {
    setQuestionVisible(false);
    if (!only) return;
    const observer = new IntersectionObserver(([entry]) => {
      setQuestionVisible(entry.isIntersecting);
    }, { root: list });
    const frame = requestAnimationFrame(() => {
      const card = list.querySelector('.item[data-id="' + CSS.escape(only) + '"] .ask');
      if (card) observer.observe(card);
    });
    return () => { cancelAnimationFrame(frame); observer.disconnect(); };
  });
  let lastRequest = "";
  const focusQuestion = (target: string) => {
    lastRequest = target;
    // Pagination must settle before measuring a form mounted below the page.
    page.toEnd();
    const node = list.querySelector<HTMLElement>('.item[data-id="' + CSS.escape(target) + '"]');
    if (!node) return;
    list.scrollTop += node.getBoundingClientRect().top - list.getBoundingClientRect().top - 12;
    const input = node.querySelector<HTMLElement>(".ask-own.on input:not(:disabled)");
    (input ?? node.querySelector<HTMLElement>("button:not(:disabled), input:not(:disabled)"))?.focus({ preventScroll: true });
  };
  const goToQuestion = () => {
    const open = openRequests();
    if (open.length) focusQuestion(open[(open.findIndex((entry) => entry.id === lastRequest) + 1) % open.length].id);
  };
  const [editingAnswer, editAnswer] = createSignal<{ id: string; current: () => boolean }>();
  createEffect(
    () => {
      const target = editingAnswer();
      return target && !queued().has(target.id) && openRequests().some((entry) => entry.id === target.id) ? target : undefined;
    },
    (target) => {
      if (!target) return;
      const frame = requestAnimationFrame(() => {
        editAnswer(undefined);
        if (target.current() && list.isConnected && selected() === id && looking(id)) focusQuestion(target.id);
      });
      return () => cancelAnimationFrame(frame);
    },
  );
  /** How the agent's answer to a message starts. */
  const answerTo = (turn: ViewItem) => page.answer(turn.ord);
  const historyButton = (side: "up" | "down") => (
    <button type="button" class="history-edge" data-direction={side} disabled={!!page.pending()}
      onClick={() => void page.more(side, true)}>
      <Show when={page.pending() === side} fallback={<Icon name={side} />}><ThreadLoader /></Show>
      {page.failed() === side ? t.attach.retry : side === "up" ? t.chat.earlier : t.chat.later}
    </button>
  );
  // Antigravity cannot go back in a conversation, and no session can in the
  // middle of a turn.
  const canRewind = () => !archived() && !props.session.needs_access && preset()?.cli !== "agy" && !busy() &&
    !view()?.rewinding && daemon() === "online" && synchronized(id);
  const goBack = async (itemId: string) => {
    if (!canRewind()) return;
    if (rewindOccupied(id)) return void confirm(t.chat.draftBusy, t.common.close);
    const current = fromPane();
    if (await confirm(t.chat.rewindConfirm, t.chat.rewind) && current() && list.isConnected && canRewind()) {
      rewind(id, itemId);
    }
  };

  const [renaming, setRenaming] = createSignal(false);
  const title = () => props.session.title || t.side.untitled;
  const rename = (title: string | null) => {
    setRenaming(false);
    if (!archived() && title?.trim() && title.trim() !== props.session.title) renameSession(id, title.trim());
  };
  /** Whether the agent is at work on a message it has not answered yet. */
  const awaited = () => busy() && (view()?.items.at(-1)?.body.kind ?? "user") === "user";
  // Why the last fork did not happen, until a turn starts.
  const feedback = activeForks.get(id) ?? forkFeedback();
  const [forking, setForking] = feedback.pending;
  const [forkProblem, setForkProblem] = feedback.problem;
  createEffect(busy, (now) => {
    if (now) setForkProblem("");
  });
  const fork = async (through?: [number, number]) => {
    if (activeForks.has(id) || archived()) return;
    const current = fromWorkplace();
    const source = threadRevision(props.session);
    setForkProblem("");
    activeForks.set(id, feedback);
    setForking(through?.[0] ?? null);
    try {
      if (!through) {
        const point = await query(id, { kind: "fork_point" }, "fork_point");
        if (!current() || archived()) return;
        if (!point.through) return void setForkProblem(t.command.noPoint);
        through = point.through;
        setForking(through[0]);
      }
      const forked = await forkSession(source, through);
      const show = current() && selected() === id && !modal() && (!narrow() || pane() === "chat");
      if (show) split(id, forked, "columns");
    } catch (error) {
      setForkProblem(t.chat.forkFailed(reasonOf(error)));
    } finally {
      activeForks.delete(id);
      setForking(undefined);
    }
  };

  return (
    <>
      <header class="chat-head" onDblClick={(event) => {
        if (!narrow() && !event.target.closest("button, input, textarea")) toggleSolo();
      }}>
        <span class="only-narrow">
          <IconButton icon="back" label={tab() ? t.thread.main : t.chat.back}
            onClick={() => tab() ? close() : setPane("list")} />
        </span>
        <div class="chat-title">
          <Show when={renaming() && !archived()} fallback={
            <button type="button" class="chat-name" disabled={archived()} title={title()}
              aria-label={archived() ? title() : title() + " · " + t.chat.rename} onClick={() => setRenaming(true)}>
              <strong>{title()}</strong>
            </button>
          }>
            <TitleInput title={props.session.title} onDone={rename} />
          </Show>
          <button type="button" class="chat-meta" disabled={archived()} title={archived() ? props.session.cwd : t.session.change} onClick={() => switchRun(props.session)}>
            <Show when={progress()}>{(label) => (
              <span class="sync-badge" role="status" aria-label={label()}>
                <ThreadLoader />
                <span class="sync-full">{label()}</span>
                <span class="sync-short">{view()?.rewinding ? t.chat.rewindShort : t.chat.syncing}</span>
              </span>
            )}</Show>
            <span class="chat-who">
              <span class="chat-engine">{preset() && t.cli[preset()!.cli]} · </span>{machine()?.name}
            </span>
            <Show
              when={props.session.worktree}
              fallback={
                <span class="chat-dir" title={props.session.cwd}>
                  {briefPath(props.session.cwd)}
                </span>
              }
            >
              {(branch) => (
                <span class="chip chip-branch" title={`${branch()} · ${props.session.cwd}`}>{branchLabel(branch())}</span>
              )}
            </Show>
          </button>
        </div>
        <Show when={!narrow()} fallback={
          <Show when={opened().length && !viewing()}>
            <button type="button" class="resume-views" aria-label={t.viewer.open(opened().length)}
              title={t.viewer.open(opened().length)} onClick={restoreViewer}>
              <Icon name="tabs" /><span>{opened().length}</span>
            </button>
          </Show>
        }><ThreadActions /></Show>
        <Show when={!narrow() && !archived()}><Wake /></Show>
        <Show when={narrow()}>
          <IconButton icon="search" label={t.search.open} onClick={() => setDialog({ kind: "search" })} />
          <IconButton icon="folder" label={t.panel.groups.tree} onClick={() => showPanel(panelTarget("tree"))} />
          <Switcher label={t.panel.title} trigger={<Icon name="tiles" />}>
            {(dismiss) => <WorkspaceBar dismiss={dismiss}>
              <ThreadActions />
              <Show when={!archived()}><Wake /></Show>
            </WorkspaceBar>}
          </Switcher>
        </Show>
        <Show when={paneCount() > 1 && !narrow()}>
          <IconButton icon="close" label={t.chat.closePane} onClick={() => closePane(id)} />
        </Show>
      </header>

      <div class="thread-stack" ref={stack}>
      <div class="thread-main">
      <Show when={props.focused && pinnedPreview()} keyed>
        {(picture) => <Zoom zoomed={picture} pinned onClose={() => setPinnedPreview(null)} />}
      </Show>
      <div class="chat-body">
        <Show when={opening()}>
          <div class="sync-placeholder" role="status"><ThreadLoader />{t.chat.waiting}</div>
        </Show>
        <div class="chat-list" ref={list} onScroll={page.onScroll} onClick={onClick}>
          <div class="chat-column">
            <Show when={view()?.loaded} fallback={
              <>
                <For each={(view()?.preview ?? []).filter(visibleStep)}>
                  {(item) => <ItemView item={item} sessionId={id} />}
                </For>
              </>
            }>
              <Show when={page.earlier()}>{historyButton("up")}</Show>
              <For each={rows()} fallback={
                <Show when={!view().items.length}>
                  <section class="first-turn">
                    <Weave />
                    <h2>{t.chat.emptySession}</h2>
                    <p>{t.chat.ready(preset() ? t.cli[preset()!.cli] : "", byId(hub.projects, props.session.project_id)?.name ?? "")}</p>
                  </section>
                </Show>
              }>
                {(item, index) => (
                  <>
                    <Show when={starts().get(item.ord)}>{(where) => (
                      <div class="run-marker" role="separator" title={where().cwd}>
                        <Icon name={where().cli} /><strong>{t.cli[where().cli]}</strong>
                        <Show when={where().model}>{(name) => <code>{name()}</code>}</Show>
                        <code>{where().worktree || briefPath(where().cwd)}</code>
                      </div>
                    )}</Show>
                    <Show when={!item.parent && item.body.kind !== "user" &&
                        (!item.ord || startsTurn(rows()[index() - 1])) && preset()}>
                      {(current) => (
                        <div class="speaker" data-ord={item.ord}>
                          <Icon name={origins().at(item.ord)?.cli ?? current().cli} />
                          <strong>{t.cli[origins().at(item.ord)?.cli ?? current().cli]}</strong>
                        </div>
                      )}
                    </Show>
                    <Show when={runFrom(item.ord)}>
                      {(run) => (
                        <StepsHead
                          run={run()}
                          first={expanded()(run())}
                          onPage={(next) => showSteps(run(), next)}
                        />
                      )}
                    </Show>
                    <Show when={folded(item.ord) !== "away"}>
                      <ItemView
                        item={item}
                        sessionId={id}
                        folded={folded(item.ord)}
                        inside={madeIn}
                        onRewind={startsTurn(item) && item.body.kind === "user" && !item.body.route?.source &&
                          !item.body.route?.wake_at && canRewind() ? () => goBack(item.id) : undefined}
                      />
                    </Show>
                    <Show when={!item.parent && item.body.kind === "agent" && item.body.done && item.body}>
                      {(reply) => (
                        <footer class="turn-foot reply-actions">
                          <Show when={!item.source_bytes}><CopyMessage compact text={() => reply().text} /></Show>
                          <Show when={!archived()}>
                            <button type="button" class="icon-btn" title={t.chat.forkHere} aria-label={t.chat.forkHere}
                              aria-disabled={forking() === item.ord ? "true" : undefined}
                              aria-busy={forking() === item.ord ? "true" : undefined}
                              disabled={forking() !== undefined && forking() !== item.ord}
                              onClick={() => void fork([item.ord, item.seq])}>
                              <Show when={forking() === item.ord} fallback={<Icon name="fork" />}><BusyDots /></Show>
                            </button>
                          </Show>
                          <ReplyTime at={item.at} stats={facts().get(item.ord)?.stats} />
                          <Show when={facts().get(item.ord)}>{(fact) =>
                            <Show when={fact().context || fact().stats?.usage}>
                              <ContextMeter reading={fact().context} usage={fact().stats?.usage ?? undefined}
                                limit={props.session.context_limit}
                                onOpen={() => contextOptions(fact().context, fact().stats?.usage ?? undefined)} />
                            </Show>
                          }</Show>
                        </footer>
                      )}
                    </Show>
                  </>
                )}
              </For>
              <Show when={page.later()}>{historyButton("down")}</Show>
            </Show>
            <For each={openRequests()} keyed={(item) => item.id}>
              {(item) => <ItemView item={item()} sessionId={id} />}
            </For>
            {/* What stands under the end of the session, where the page reaches it. */}
            <Show when={page.attached()}>
              <Show when={awaitingFirstPrompt()}>
                <div class="run-marker" role="status">
                  <Icon name="shuttle" /><strong>{t.session.ready}</strong><code>{props.session.model}</code>
                </div>
              </Show>
              {/* The agent has the word before it has said anything. */}
              <Show when={awaited() && preset()}>
                {(current) => (
                  <div class="speaker fresh">
                    <strong>{t.cli[current().cli]}</strong>
                  </div>
                )}
              </Show>
              <Switch>
                <Match when={view()?.state === "running"}>
                  <p class="activity" role="status">
                    <Show when={activity()} fallback={<><StateMark state="running" />{t.chat.running}</>}>
                      {(tools) => <ToolStack activity={tools()} />}
                    </Show>
                  </p>
                </Match>
                <Match when={view()?.state === "needs_input" && !openRequests().length}>
                  <p class="activity">
                    <StateMark state="needs_input" />
                    {t.chat.needsInput}
                  </p>
                </Match>
                <Match when={props.session.background}>
                  <p class="activity"><StateMark state="idle" background />{t.item.activity.background}</p>
                </Match>
              </Switch>
              <Show when={summaryId()}>
                {(anchor) => <ThreadChanges sessionId={id} anchor={anchor()} changes={changes()}
                  disabled={staleFiles()} latest={latestFile} />}
              </Show>
              <Show when={filterFailed() || clipped() && (earlier.failed() || earlier.more())}>
                <button type="button" class="thread-earlier"
                  onClick={() => filterFailed() ? outside.reload() : earlier.retry()}>
                  {filterFailed() || earlier.failed() ? t.attach.retry : t.chat.moreRecords}
                </button>
              </Show>
            </Show>
          </div>
        </div>
        <Show when={page.turns().length > 1}>
          <TurnRail turns={page.turns()} initialOrd={saved.anchor && page.position(saved.anchor.id)}
            item={page.item} attached={page.attached()} list={() => list} answer={answerTo} onGo={(ord) => {
              if (sought()?.sessionId === id) setSought(null);
              void page.toTurn(ord);
            }} />
        </Show>
        <Show when={page.away()}>
          <button type="button" class="latest" aria-label={t.chat.latest} title={t.chat.latest} onClick={latest}>
            <Icon name="down" />
            <span class="not-narrow">{t.chat.latest}</span>
          </button>
        </Show>
        <Show when={page.pending() === "seek"}>
          <span class="history-locating" role="status"><ThreadLoader />{t.chat.locating}</span>
        </Show>
      </div>

      <div class="chat-foot">
        <Show when={!questionVisible() && openRequests().length}>
          {(count) => (
            <button type="button" class="ask-anchor" onClick={goToQuestion}>
              <StateMark state="needs_input" />{t.item.pending(count())}
              <span class="grow" /><Icon name="up" />
            </button>
          )}
        </Show>
        <Show when={view()?.error === t.chat.draftStorage || view()?.error === t.chat.storageFull}>
          <p class="notice-line problem" role="alert">{view()?.error}</p>
        </Show>
        <Switch>
          <Match when={machine() && !machine()!.endpoint}>
            <div class="notice-line">{t.link.detached}
              <Show when={view()?.pendingDraft || missingMessages().some((entry) => entry.sessionId === id)}>
                <Button onClick={() => setDialog({ kind: "recovery" })}>{t.recovery.recover}</Button>
              </Show>
            </div>
          </Match>
          <Match when={!machine()?.online}>
            <p class="notice-line">{t.link.machineOffline}</p>
          </Match>
          <Match when={machine() && content.rejections[machine()!.id]}>
            {(text) => <div class="notice-line problem" role="alert">
              {text()} <Button onClick={() => retryMachine(targetOf(id))}>{t.link.reconnect}</Button>
            </div>}
          </Match>
          <Match when={daemon() !== "online" && !opening()}>
            <p class="notice-line">{t.link.machineConnecting}</p>
          </Match>
          <Match when={view()?.syncError}>
            {(text) => <div class="notice-line problem" role="alert">
              {text()} <Button onClick={() => syncSession(id)}>{t.chat.retrySync}</Button>
            </div>}
          </Match>
          <Match when={view()?.error !== t.chat.draftStorage && view()?.error !== t.chat.storageFull && view()?.error}>
            {(text) => <p class="notice-line problem">{text()}</p>}
          </Match>
          <Match when={page.failed() === "seek"}>
            <button type="button" class="notice-line problem" onClick={() => {
              const target = sought();
              if (target?.sessionId === id) setSought({ ...target });
              else page.retry();
            }}>{t.chat.historyFailed}</button>
          </Match>
          <Match when={notFound()}>
            <button type="button" class="notice-line" onClick={() => setNotFound(false)}>{t.chat.notFound} ×</button>
          </Match>
        </Switch>
        <div class="fork-status" role="status">
          <Show when={forking() !== undefined}><Weave />{t.chat.forking}</Show>
          <Show when={forkProblem()}>{(text) => <span class="problem">{text()}</span>}</Show>
        </div>
        <Show when={!archived()} fallback={
          <div class="archive-notice">
            <Icon name="archive" /><span>{t.side.readOnly}</span>
            <Button disabled={archiving(id) || hub.status !== "online"} onClick={() => void archiveSession(props.session)}>
              {archiving(id) ? t.side.restoring : t.side.unarchive}
            </Button>
          </div>
        }>
          <Show when={machine()?.endpoint}>
            <Show when={props.session.needs_access}>
              <div class="notice-line">
                {t.chat.restricted}
                <Button disabled={hub.status !== "online"} onClick={async () => {
                  const thread = threadRevision(props.session);
                  if (await confirm(t.chat.restricted, t.chat.confirmAccess)) confirmAccess(thread);
                }}>{t.chat.confirmAccess}</Button>
              </div>
            </Show>
            <Composer
              sessionId={id}
              cli={preset()?.cli ?? "claude"}
              session={props.session}
              preset={preset()}
              focus={props.focused}
              busy={busy()}
              queue={view()?.queue ?? []}
              // Whoever sends a message wants to see what comes of it.
              onSend={latest}
              onRename={(title) => title ? rename(title) : setRenaming(true)}
              onFork={() => {
                if (activeForks.has(id)) return true;
                const items = view()?.items ?? [];
                for (let at = items.length - 1; at >= 0; at--) {
                  const item = items[at];
                  if (!item.parent && item.body.kind === "agent" && item.body.done) {
                    void fork([item.ord, item.seq]);
                    return true;
                  }
                }
                if (!view()?.start) return false;
                void fork();
                return true;
              }}
              onEditAnswer={(id, current) => editAnswer({ id, current })}
            />
          </Show>
        </Show>
      </div>
      </div>
      <Show when={tab()}>
        <aside class="thread-panel" aria-label={tab() === "note" ? t.thread.note : t.wake.title}>
          <Switch>
            <Match when={tab() === "note"}><ThreadNote id={id} /></Match>
            <Match when={tab() === "wake"}><Wakes session={props.session} machine={machine()?.id ?? ""} /></Match>
          </Switch>
        </aside>
      </Show>
      <Show when={!archived()}>
        <ExcerptTools root={() => stack} ask={(text) => insertText(id, text, "end")} />
      </Show>
      </div>
    </>
  );
}

/** The session's title while it is being changed. Enter or leaving the
 *  field keeps the new title, Escape the old one. */
function TitleInput(props: { title: string; onDone: (title: string | null) => void }): JSX.Element {
  let field!: HTMLInputElement;
  let done = false;
  const finish = (title: string | null) => {
    if (done) return;
    done = true;
    props.onDone(title);
  };
  onSettled(() => {
    field.focus();
    field.select();
  });
  return (
    <input
      ref={field}
      class="title-input"
      value={props.title}
      aria-label={t.chat.rename}
      onKeyDown={(event) => {
        if (event.isComposing || event.keyCode === 229) return;
        if (event.key === "Enter") {
          event.preventDefault();
          finish(event.currentTarget.value);
        }
        else if (event.key === "Escape") {
          event.preventDefault();
          finish(null);
        }
      }}
      onBlur={(event) => finish(event.currentTarget.value)}
    />
  );
}
