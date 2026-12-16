// The part of a session that is on the page, and where the reader is in it.
// A session can have thousands of items; the page holds some of its turns:
// the last ones, then the ones before them as the reader goes up towards
// them, or the ones around a message they asked for. So a long session
// opens and scrolls like a short one. While the reader is at the end of the
// session the page follows what is added there.

import { createEffect, createMemo, createSignal, flush, untrack } from "solid-js";

import { calm } from "../lib/device";
import { needsReply, startsTurn, type Run } from "../lib/steps";
import { lowerBound } from "../lib/list";
import { reading, type Anchor } from "../state/reading";
import { content, itemPosition, pageBefore, pageBoundary, pageOf, type ViewItem } from "../state/sessions";

/** Mount only the last few turns. Fill a short screen on the next frame. */
const LAST_ITEMS = 10;
/** Turns are added as many at a time as hold this many items. */
const MORE_ITEMS = 12;
/** The page holds about this many items: past that, what is added at one
 *  end is let go of at the other. */
const MOST_ITEMS = 96;
/** How near an end of the page the reader comes, in px, before the turns
 *  beyond it are added. Twice as far off, turns can be let go of. */
const REACH = 1500;
/** The reader is at the bottom within this many px of it. */
const AT_BOTTOM = 80;

type Reveal = (ord: number, parents: ViewItem[]) => void;

export interface Page {
  /** The user's own messages in the session, where its turns begin. */
  turns: () => number[];
  item: (ord: number) => ViewItem;
  /** Long turns keep earlier edits for the summary. */
  shown: () => ViewItem[];
  earlier: () => ViewItem[];
  partial: () => boolean;
  parts: () => ReadonlyMap<number, Run>;
  /** Whether the page goes on to the end of the session. */
  attached: () => boolean;
  lastReply: () => string | undefined;
  /** Whether the reader is somewhere else than at the end of the session. */
  away: () => boolean;
  /** Takes the element that scrolls, whose first child holds the items, and
   *  starts at the end of the session. Returns what ends the watch. */
  watch: (list: HTMLElement) => () => void;
  /** For the element's scroll event. */
  onScroll: () => void;
  /** Hold the first visible message while delayed file status changes earlier steps. */
  preserve: () => void;
  /** The reader is at something on the page: it stops following the end
   *  until they are back there. */
  hold: () => void;
  /** Goes to the end of the session and follows it. */
  toEnd: () => void;
  /** Brings an item into sight: where it is not on the page, the page
   *  becomes the turns around it. `place` moves the list to it, and is told
   *  whether the item was on the page before. */
  bring: (itemId: string, place: (found: HTMLElement, was: boolean) => void, reveal?: Reveal) => boolean;
  /** Goes to a message of the user: smoothly where it was on the page. */
  toTurn: (turn: ViewItem) => void;
}

export function createPage(sessionId: string, filtering: () => boolean): Page {
  const items = () => content.views[sessionId]?.items ?? [];
  const count = () => items().length;
  const starts = () => content.views[sessionId]?.turns ?? [];
  const promptAt = (at: number) => {
    const all = starts();
    return all[lowerBound(all, at + 1) - 1] ?? 0;
  };
  const turnAt = (at: number) => pageBoundary(sessionId, promptAt(at), at);
  const turnFrom = (at: number) => {
    const next = starts()[lowerBound(starts(), at)] ?? count();
    return next <= at ? next : pageBoundary(sessionId, promptAt(at), at, next);
  };

  // Bound live output in both directions. At the end, a burst can replace
  // the whole window. While the reader is away it must stay below the
  // current page, including when no explicit stop has been set yet.
  const saved = reading(sessionId);
  let resume = saved.anchor;
  let pinned = !resume;
  const [away, setAway] = createSignal(!pinned);
  const tail = () => Math.max(starts()[starts().length - 3] ?? 0, pageBefore(sessionId, count(), LAST_ITEMS));
  // On a warm return, mount the saved turn with the preceding page that
  // fill would add. A file anchor names its prompt and needs the end of the turn.
  const initial = untrack(() => {
    if (!resume || resume.file !== undefined || !content.views[sessionId]?.loaded) return;
    const ord = itemPosition(sessionId, resume.id);
    if (ord === undefined || ord >= turnAt(tail())) return;
    const at = -resume.offset >= REACH ? ord : pageBefore(sessionId, turnAt(ord), MORE_ITEMS);
    return { start: { at, end: count() }, stop: ord + LAST_ITEMS };
  });
  // Keep pages already expanded to fill the viewport. A long run of
  // Git-filtered edits can contribute no visible rows at all.
  const [start, setStart] = createSignal(initial?.start ?? null);
  const extend = (at: number) => setStart({ at, end: count() });
  const [stop, setStop] = createSignal(initial?.stop ?? null);
  const from = createMemo(() => {
    const held = start();
    if (!held || held.at >= count() || !away() && count() > held.end + MOST_ITEMS) return turnAt(tail());
    return turnAt(held.at);
  });
  const to = createMemo(() => {
    const held = stop();
    if (held !== null && held > from()) return turnFrom(held);
    const first = start();
    if (away() && first && count() > first.end + MORE_ITEMS) return turnFrom(first.end + MORE_ITEMS);
    return count();
  });
  const attached = () => to() === count();
  const partial = () => !attached() && promptAt(to()) !== to();
  const page = createMemo(() => {
    const first = promptAt(from());
    const end = starts()[lowerBound(starts(), first + 1)];
    const state = content.views[sessionId]?.state;
    const settled = end !== undefined ? end <= to()
      : attached() && state !== "running" && state !== "needs_input";
    return pageOf(sessionId, from(), to(), settled ? first : from());
  });
  const shown = () => page().items;

  let list!: HTMLElement;
  // The page follows new output only while the reader is at the bottom.
  // A scroll on its way to a message is not cut short by adding to the page.
  let travelling = false;
  /** How far under the top of the list's box an element is. */
  const under = (node: Element) => node.getBoundingClientRect().top - list.getBoundingClientRect().top;
  const fromBottom = () => list.scrollHeight - list.scrollTop - list.clientHeight;
  const nodeOf = (itemId: string) => list.querySelector<HTMLElement>(`[data-id="${CSS.escape(itemId)}"]`);
  const nodeAt = (ord: number) => (ord < count() ? nodeOf(items()[ord].id) : null);

  /** Has the page begin at `at`, with what is in sight held where it is. */
  const begin = (at: number) => {
    const restoring = pendingFile?.top === list.scrollTop && pendingFile;
    const height = list.scrollHeight;
    extend(at);
    flush();
    list.scrollTop += list.scrollHeight - height;
    if (restoring) restoring.top = list.scrollTop;
  };
  /** Adds the turns beyond an end of the page the reader is near, and lets
   *  go of as many at the other end once those are far off. */
  const fill = () => {
    if (travelling || filtering() || list.scrollTop < 0 || fromBottom() < -1) return;
    // The page has come to the end of the session: it goes on with it.
    if (pinned && stop() !== null && attached()) setStop(null);
    if (from() > 0 && list.scrollTop < REACH) {
      begin(turnAt(pageBefore(sessionId, from(), MORE_ITEMS)));
      const end = turnFrom(from() + MOST_ITEMS);
      const node = end < to() ? nodeAt(end) : null;
      if (!pinned && node && under(node) > list.clientHeight + 2 * REACH) setStop(end);
    } else if (!attached() && fromBottom() < REACH) {
      setStop(to() + MORE_ITEMS);
      flush();
      const first = turnAt(to() - MOST_ITEMS);
      const node = first > from() ? nodeAt(first) : null;
      if (node && -under(node) > 2 * REACH) begin(first);
    }
  };
  /** At the end of the session, lets go of the turns before the last ones
   *  once they are far up: the page begins with the last turns again. */
  const trim = () => {
    if (start() === null) return;
    const first = turnAt(tail());
    if (first > from()) {
      const node = nodeAt(first);
      if (!node || -under(node) < 2 * REACH) return;
    }
    setStart(null);
  };
  let seen = 0;
  let viewportHeight = 0;
  let readingHeight = 0;
  let readFromStart: string | undefined;
  const lastReply = () => {
    const recent = shown();
    for (let index = recent.length - 1; index >= 0; index--) {
      const item = recent[index];
      if (item.parent) continue;
      if (startsTurn(item)) return;
      if (item.body.kind === "agent" || item.body.kind === "notice" && item.body.level === "error") return item.id;
    }
  };
  const lastAnswer = () => {
    const id = lastReply();
    return id ? nodeOf(id) : undefined;
  };
  const toEnd = () => {
    resume = saved.anchor = undefined;
    pinned = true;
    setAway(false);
    setStart(null);
    setStop(null);
    flush();
    readFromStart = lastAnswer()?.dataset.id;
    list.scrollTop = list.scrollHeight;
  };
  const anchor = (): Anchor | undefined => {
    const edge = list.getBoundingClientRect().top;
    for (const node of list.querySelectorAll<HTMLElement>(".chat-column > :is([data-id], [data-run], [data-summary])")) {
      const box = node.getBoundingClientRect();
      if (box.bottom <= edge || !box.height) continue;
      if (node.dataset.summary) {
        const files = node.querySelectorAll<HTMLElement>("[data-change]");
        let from = 0, to = files.length;
        while (from < to) {
          const mid = (from + to) >>> 1;
          if (files[mid].getBoundingClientRect().bottom <= edge) from = mid + 1;
          else to = mid;
        }
        const file = files[from];
        return { id: node.dataset.summary, file: file?.dataset.change ?? "", offset: under(file ?? node) };
      }
      return { id: (node.dataset.run ?? node.dataset.id)!, offset: box.top - edge, run: !!node.dataset.run };
    }
  };
  let frame = 0;
  const capture = () => {
    if (!resume && !travelling && list.clientHeight) {
      saved.anchor = pinned ? undefined : pendingFile?.top === list.scrollTop ? pendingFile.anchor : anchor();
    }
  };
  const remember = () => {
    if (frame || resume || travelling || (pinned && !saved.anchor)) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      capture();
    });
  };
  let pendingFile: { anchor: Anchor; top: number } | undefined;
  const find = (id: string, run?: boolean, file?: string) => {
    if (file !== undefined) {
      const group = list.querySelector<HTMLElement>('[data-summary="' + CSS.escape(id) + '"]');
      if (group) return group.querySelector<HTMLElement>('[data-change="' + CSS.escape(file) + '"]') ?? group;
    }
    const head = () => list.querySelector<HTMLElement>('[data-run="' + CSS.escape(id) + '"]');
    return run ? head() ?? nodeOf(id) : nodeOf(id) ?? head();
  };
  const preserve = () => {
    if (!list || pinned || travelling || !list.isConnected) return;
    const current = list.scrollTop;
    // The file list can arrive later than its turn. Only return to the
    // saved file if the reader has not moved during the Git query.
    const pending = pendingFile?.top === current ? pendingFile : undefined;
    const before = pending?.anchor ?? anchor();
    if (!before) return;
    requestAnimationFrame(() => {
      if (pendingFile === pending) pendingFile = undefined;
      if (pinned || travelling || !list.isConnected || list.scrollTop !== (pending?.top ?? current)) return;
      const after = find(before.id, before.run, before.file);
      if (after) list.scrollTop += under(after) - before.offset;
    });
  };
  const onScroll = () => {
    if (!list.clientHeight || resume && content.views[sessionId]?.loaded) return;
    // Transforms during the entrance animation can round overflow up by
    // one pixel without triggering another ResizeObserver callback.
    if (Math.abs(list.scrollHeight - seen) <= 1 && list.clientHeight === viewportHeight) {
      pinned = attached() && fromBottom() < AT_BOTTOM;
    }
    setAway(!pinned);
    if (!content.views[sessionId]?.loaded) {
      // A preview has no positions in the full list. Follow a visible
      // message without pinning the first page to ordinal zero.
      if (!saved.anchor) resume = pinned ? undefined : anchor();
      return;
    }
    remember();
    if (pinned) trim();
    // Away from the end the page begins where it does, whatever is added.
    else if (start() === null) extend(from());
    fill();
  };
  const bring = (itemId: string, place: (found: HTMLElement, was: boolean) => void, reveal?: Reveal, saved?: Anchor) => {
    const ord = itemPosition(sessionId, itemId) ?? -1;
    const parents: ViewItem[] = [];
    let root = ord;
    if (ord >= 0 && reveal && !needsReply(items()[ord])) {
      // Nested work can arrive long after the turn containing its card.
      while (items()[root]?.parent) {
        const parent = itemPosition(sessionId, items()[root].parent!);
        if (parent === undefined || parent >= root) return false;
        parents.push(items()[parent]);
        root = parent;
      }
    }
    // A file anchor is keyed by its prompt but lives at the end of the
    // turn. Mount the last page before waiting for Git to reveal the file.
    if (ord >= 0 && saved?.file !== undefined) {
      root = (starts()[lowerBound(starts(), ord + 1)] ?? count()) - 1;
    }
    const was = root >= from() && root < to();
    if (root >= 0 && !was) {
      setAway(true);
      extend(root);
      setStop(root + LAST_ITEMS);
      flush();
    }
    if (ord >= 0 && reveal && (parents.length || !nodeOf(itemId))) {
      reveal(ord, parents);
      flush();
    }
    const found = find(itemId, saved?.run, saved?.file) ??
      (ord >= 0 && saved?.file !== undefined ? nodeAt(root) ?? list.firstElementChild as HTMLElement : null);
    if (!found) return false;
    resume = undefined;
    pinned = false;
    place(found, was);
    onScroll();
    return true;
  };
  const toTurn = (turn: ViewItem) =>
    bring(turn.id, (found, was) => {
      const top = list.scrollTop + under(found) - 12;
      if (!was || calm.matches) return void (list.scrollTop = top);
      travelling = true;
      const arrived = () => {
        list.removeEventListener("scrollend", arrived);
        window.clearTimeout(late);
        travelling = false;
        fill();
      };
      // Where nothing says that a scroll has ended, it has after a while.
      const late = window.setTimeout(arrived, 1200);
      list.addEventListener("scrollend", arrived);
      list.scrollTo({ top, behavior: "smooth" });
    });
  // Resuming a pane can wait on a history page whose arrival does not
  // change the column height, for example a collapsed run of tools.
  const [waiting, setWaiting] = createSignal("");
  let resize: (() => void) | undefined;
  createEffect(() => {
    const id = waiting();
    if (!id) return;
    const current = content.views[sessionId];
    void current?.rev;
    return !current?.syncing || itemPosition(sessionId, id) !== undefined;
  }, (ready) => {
    if (!ready) return;
    const next = requestAnimationFrame(() => { if (resume) resize?.(); });
    return () => cancelAnimationFrame(next);
  });
  let fillFrame = 0;
  const scheduleFill = () => {
    // The first resize places the page before paint. Filling at scrollTop
    // zero before that would mount an extra page during a switch.
    if (!viewportHeight) return;
    fillFrame ||= requestAnimationFrame(() => {
      fillFrame = 0;
      if (list?.clientHeight && !resume) fill();
    });
  };
  // A Git-filtered page may add no height at all. Keep looking across
  // empty pages even when neither scroll nor ResizeObserver fires.
  createEffect(() => [from(), to()], scheduleFill);
  createEffect(filtering, (busy) => { if (!busy) scheduleFill(); });
  const watch = (element: HTMLElement) => {
    list = element;
    // Whatever moves the bottom keeps it in view: new output, an answer
    // picked in a form, a picture that loads, the queue growing under the list.
    resize = () => {
      viewportHeight = list.clientHeight;
      if (!viewportHeight) return;
      // Opening the keyboard alone must never take the reader back to the start.
      if (document.documentElement.hasAttribute("data-keyboard")) {
        readingHeight = Math.max(readingHeight, viewportHeight);
      } else {
        readingHeight = viewportHeight;
      }
      if (resume && content.views[sessionId]?.loaded) {
        const saved = resume;
        const { id, offset, file } = saved;
        if (itemPosition(sessionId, id) === undefined && content.views[sessionId]?.syncing) {
          setWaiting(id);
          return;
        }
        resume = undefined;
        setWaiting("");
        pinned = true;
        bring(id, (found) => {
          list.scrollTop += under(found) - offset;
          if (file !== undefined && !found.closest("[data-summary]")) {
            pendingFile = { anchor: saved, top: list.scrollTop };
          }
        }, undefined, saved);
      }
      if (pinned) {
        const answer = lastAnswer();
        const id = answer?.dataset.id;
        if (answer && id && id !== readFromStart && content.views[sessionId]?.loaded &&
            (answer.offsetHeight > readingHeight || list.scrollHeight - list.scrollTop - under(answer) > list.clientHeight)) {
          readFromStart = id;
          list.scrollTop += under(answer) - 10;
          pinned = false;
          setAway(true);
          if (start() === null) extend(from());
        } else {
          list.scrollTop = list.scrollHeight;
          trim();
        }
      }
      // Expanding the page synchronously in a ResizeObserver can trigger
      // another layout of the same column in this observation cycle.
      scheduleFill();
      seen = list.scrollHeight;
      remember();
    };
    const watcher = new ResizeObserver(resize);
    watcher.observe(list);
    watcher.observe(list.firstElementChild!);
    return () => {
      if (frame) capture();
      resize = undefined;
      watcher.disconnect();
      cancelAnimationFrame(frame);
      cancelAnimationFrame(fillFrame);
    };
  };

  return { turns: starts, item: (ord) => items()[ord], shown, parts: () => page().parts, partial,
    earlier: () => page().earlier, attached, lastReply, away, watch, onScroll, preserve, hold: () => (pinned = false),
    toEnd, bring, toTurn };
}
