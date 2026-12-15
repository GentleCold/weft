// The part of a session that is on the page, and where the reader is in it.
// A session can have thousands of items; the page holds some of its turns:
// the last ones, then the ones before them as the reader goes up towards
// them, or the ones around a message they asked for. So a long session
// opens and scrolls like a short one. While the reader is at the end of the
// session the page follows what is added there.

import { createMemo, createSignal, flush, untrack } from "solid-js";

import { calm } from "../lib/device";
import { content, readAll, type ViewItem } from "../state/sessions";

/** A session opens with its last turns: as many as hold this many items. */
const LAST_ITEMS = 60;
/** Turns are added as many at a time as hold this many items. */
const MORE_ITEMS = 40;
/** The page holds about this many items: past that, what is added at one
 *  end is let go of at the other. */
const MOST_ITEMS = 300;
/** How near an end of the page the reader comes, in px, before the turns
 *  beyond it are added. Twice as far off, turns can be let go of. */
const REACH = 1500;
/** The reader is at the bottom within this many px of it. */
const AT_BOTTOM = 80;

export interface Page {
  /** The user's own messages in the session, where its turns begin. */
  turns: () => ViewItem[];
  /** The items on the page: whole turns that follow each other. */
  shown: () => ViewItem[];
  /** Whether the page goes on to the end of the session. */
  attached: () => boolean;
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
  bring: (itemId: string, place: (found: HTMLElement, was: boolean) => void) => void;
  /** Goes to a message of the user: smoothly where it was on the page. */
  toTurn: (turn: ViewItem) => void;
}

export function createPage(sessionId: string): Page {
  const items = () => content.views[sessionId]?.items ?? [];
  const count = () => items().length;
  const turns = createMemo(() => readAll(sessionId, (all) => all.filter((item) => item.body.kind === "user")), {
    equals: (a, b) => a.length === b.length && a.every((turn, at) => turn === b[at]),
  });
  const starts = createMemo(() => {
    const all = turns();
    return untrack(() => all.map((turn) => turn.ord));
  });
  /** Where the turn that holds position `at` begins. */
  const turnAt = (at: number) => {
    const all = starts();
    let turn = all.length - 1;
    while (turn >= 0 && all[turn] > at) turn--;
    return turn < 0 ? 0 : all[turn];
  };
  /** Where the first turn from position `at` on begins: at the end of the
   *  session if none does. */
  const turnFrom = (at: number) => starts().find((ord) => ord >= at) ?? count();

  // Where the reader has the page begin and end. While `start` is null the
  // page begins with the last turns, whatever is added after them; while
  // `stop` is null it goes on to the end of the session.
  const [start, setStart] = createSignal<number | null>(null);
  const [stop, setStop] = createSignal<number | null>(null);
  const from = createMemo(() => {
    const held = start();
    return turnAt(held !== null && held < count() ? held : Math.max(0, count() - LAST_ITEMS));
  });
  const to = createMemo(() => {
    const held = stop();
    return held !== null && held > from() ? turnFrom(held) : count();
  });
  const attached = () => to() === count();
  const shown = createMemo(() => items().slice(from(), to()));

  let list!: HTMLElement;
  // The page follows new output only while the reader is at the bottom.
  let pinned = true;
  const [away, setAway] = createSignal(false);
  // A scroll on its way to a message is not cut short by adding to the page.
  let travelling = false;
  /** How far under the top of the list's box an element is. */
  const under = (node: Element) => node.getBoundingClientRect().top - list.getBoundingClientRect().top;
  const fromBottom = () => list.scrollHeight - list.scrollTop - list.clientHeight;
  const nodeOf = (itemId: string) => list.querySelector<HTMLElement>(`[data-id="${CSS.escape(itemId)}"]`);
  const nodeAt = (ord: number) => (ord < count() ? nodeOf(items()[ord].id) : null);

  /** Has the page begin at `at`, with what is in sight held where it is. */
  const begin = (at: number) => {
    const height = list.scrollHeight;
    setStart(at);
    flush();
    list.scrollTop += list.scrollHeight - height;
  };
  /** Adds the turns beyond an end of the page the reader is near, and lets
   *  go of as many at the other end once those are far off. */
  const fill = () => {
    if (travelling || list.scrollTop < 0 || fromBottom() < -1) return;
    // The page has come to the end of the session: it goes on with it.
    if (stop() !== null && attached()) setStop(null);
    if (from() > 0 && list.scrollTop < REACH) {
      begin(turnAt(Math.max(0, from() - MORE_ITEMS)));
      const end = turnFrom(from() + MOST_ITEMS);
      const node = end < to() ? nodeAt(end) : null;
      if (node && under(node) > list.clientHeight + 2 * REACH) setStop(end);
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
    const first = turnAt(Math.max(0, count() - LAST_ITEMS));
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
  const lastAnswer = () => {
    const recent = shown();
    for (let index = recent.length - 1; index >= 0; index--) {
      const item = recent[index];
      if (item.parent) continue;
      if (item.body.kind === "user") return;
      if (item.body.kind === "agent") return nodeOf(item.id);
    }
  };
  const toEnd = () => {
    pinned = true;
    setAway(false);
    setStart(null);
    setStop(null);
    flush();
    readFromStart = lastAnswer()?.dataset.id;
    list.scrollTop = list.scrollHeight;
  };
  let previewAnchor: { id: string; offset: number } | undefined;
  const preserve = () => {
    if (!list || pinned || travelling || !list.isConnected) return;
    const current = list.scrollTop;
    const first = Array.from(list.querySelectorAll<HTMLElement>("[data-id]"))
      .find((node) => under(node) + node.offsetHeight > 0);
    const id = first?.dataset.id;
    if (!first || !id) return;
    const before = under(first);
    requestAnimationFrame(() => {
      if (pinned || travelling || !list.isConnected || list.scrollTop !== current) return;
      const after = nodeOf(id);
      if (after) list.scrollTop += under(after) - before;
    });
  };
  const onScroll = () => {
    if (list.scrollHeight === seen && list.clientHeight === viewportHeight) {
      pinned = attached() && fromBottom() < AT_BOTTOM;
    }
    setAway(!pinned);
    if (!content.views[sessionId]?.loaded) {
      // A preview has no positions in the full list. Keep a visible
      // message as the anchor without pinning the first page to ordinal 0.
      const node = !pinned && Array.from(list.querySelectorAll<HTMLElement>("[data-id]"))
        .find((row) => under(row) + row.offsetHeight > 0);
      previewAnchor = node && node.dataset.id ? { id: node.dataset.id, offset: under(node) } : undefined;
      return;
    }
    if (pinned) trim();
    // Away from the end the page begins where it does, whatever is added.
    else if (start() === null) setStart(from());
    fill();
  };
  const bring = (itemId: string, place: (found: HTMLElement, was: boolean) => void) => {
    const ord = items().findIndex((item) => item.id === itemId);
    const was = ord >= from() && ord < to();
    if (ord >= 0 && !was) {
      setStart(ord);
      setStop(ord + LAST_ITEMS);
      flush();
    }
    const found = nodeOf(itemId);
    if (!found) return;
    pinned = false;
    place(found, was);
    onScroll();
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
  const watch = (element: HTMLElement) => {
    list = element;
    list.scrollTop = list.scrollHeight;
    // Whatever moves the bottom keeps it in view: new output, an answer
    // picked in a form, a picture that loads, the queue growing under the list.
    const watcher = new ResizeObserver(() => {
      viewportHeight = list.clientHeight;
      // Opening the keyboard alone must never take the reader back to the start.
      if (document.documentElement.hasAttribute("data-keyboard")) {
        readingHeight = Math.max(readingHeight, viewportHeight);
      } else {
        readingHeight = viewportHeight;
      }
      if (previewAnchor && content.views[sessionId]?.loaded && viewportHeight > 0) {
        const { id, offset } = previewAnchor;
        previewAnchor = undefined;
        bring(id, (found) => { list.scrollTop += under(found) - offset; });
      }
      if (pinned && viewportHeight > 0) {
        const answer = lastAnswer();
        const id = answer?.dataset.id;
        if (answer && id && id !== readFromStart && answer.offsetHeight > readingHeight &&
            content.views[sessionId]?.loaded) {
          readFromStart = id;
          list.scrollTop += under(answer) - 10;
          pinned = false;
          setAway(true);
          if (start() === null) setStart(from());
        } else {
          list.scrollTop = list.scrollHeight;
          trim();
        }
      }
      fill();
      seen = list.scrollHeight;
    });
    watcher.observe(list);
    watcher.observe(list.firstElementChild!);
    return () => watcher.disconnect();
  };

  return { turns, shown, attached, away, watch, onScroll, preserve, hold: () => (pinned = false), toEnd, bring, toTurn };
}
