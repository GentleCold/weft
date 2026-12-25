// The part of a session that is on the page, and where the reader is in it.
// A session can have thousands of items; the page holds some of its turns:
// the last ones, then the ones before them as the reader goes up towards
// them, or the ones around a message they asked for. So a long session
// opens and scrolls like a short one. While the reader is at the end of the
// session the page follows what is added there.

import { createEffect, createMemo, createSignal, flush, untrack } from "solid-js";

import { calm } from "../lib/device";
import { ownPrompt } from "../lib/history";
import { needsReply, startsTurn } from "../lib/steps";
import { lowerBound } from "../lib/list";
import { reading, type Anchor } from "../state/reading";
import type { HistoryCursor } from "../proto";
import { content, itemPosition, synchronized, type ViewItem } from "../state/sessions";
import { createTranscript } from "../state/transcript";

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

export function createPage(sessionId: string, reveal: Reveal, editTurn: () => string | null | undefined = () => null) {
  const saved = reading(sessionId);
  const source = createTranscript(sessionId, () => pinned ? undefined : saved.anchor?.id);
  const { item, items, turns: starts, start: firstLoaded, position } = source;
  const count = () => firstLoaded() + items().length;
  const promptAt = (at: number) => {
    const all = starts();
    return all[lowerBound(all, at + 1) - 1] ?? firstLoaded();
  };
  const turnAt = (at: number) => source.boundary(promptAt(at), at);
  const turnFrom = (at: number) => {
    const next = starts()[lowerBound(starts(), at)] ?? count();
    return next <= at ? next : source.boundary(promptAt(at), at, next);
  };

  // Bound live output in both directions. At the end, a burst can replace
  // the whole window. While the reader is away it must stay below the
  // current page, including when no explicit stop has been set yet.
  let resume = saved.anchor;
  let pinned = !resume;
  const [away, setAway] = createSignal(!pinned);
  const tail = () => Math.max(starts()[starts().length - 3] ?? 0, source.before(count(), LAST_ITEMS));
  // On a warm return, mount the saved turn with the preceding page that
  // fill would add. A file anchor names its prompt and needs the end of the turn.
  const initial = untrack(() => {
    if (!resume || resume.file !== undefined || !content.views[sessionId]?.loaded) return;
    const ord = position(resume.id);
    if (ord === undefined || ord >= turnAt(tail())) return;
    const at = -resume.offset >= REACH ? ord : source.before(turnAt(ord), MORE_ITEMS);
    return { start: { at, end: count() }, stop: ord + LAST_ITEMS };
  });
  // Keep pages already expanded to fill the viewport. A long run of
  // Git-filtered edits can contribute no visible rows at all.
  const [start, setStart] = createSignal(initial?.start ?? null);
  const extend = (at: number) => setStart({ at, end: count() });
  const [stop, setStop] = createSignal(initial?.stop ?? null);
  const from = createMemo(() => {
    const held = start();
    if (!held || held.at >= count() || !away() && (held.at < firstLoaded() || count() > held.end + MOST_ITEMS)) {
      return turnAt(tail());
    }
    // Paging forward can drop the oldest chunk while joining the live
    // range. Start at the first surviving row, never at the newest turn.
    return turnAt(Math.max(held.at, firstLoaded()));
  });
  const to = createMemo(() => {
    const held = stop();
    if (held !== null && held > from()) return turnFrom(held);
    const first = start();
    if (away() && first && first.end + MORE_ITEMS > from() && count() > first.end + MORE_ITEMS) {
      return turnFrom(first.end + MORE_ITEMS);
    }
    return count();
  });
  const attached = () => source.reachesLive() && to() === count();
  const page = createMemo(() => source.page(from(), to()));
  const shown = () => page().items;

  let list!: HTMLElement;
  // The page follows new output only while the reader is at the bottom.
  // A scroll on its way to a message is not cut short by adding to the page.
  let travelling = false;
  /** How far under the top of the list's box an element is. */
  const under = (node: Element) => node.getBoundingClientRect().top - list.getBoundingClientRect().top;
  const fromBottom = () => list.scrollHeight - list.scrollTop - list.clientHeight;
  const nodeOf = (itemId: string) => list.querySelector<HTMLElement>(`[data-id="${CSS.escape(itemId)}"]`);
  const nodeAt = (ord: number) => (ord >= firstLoaded() && ord < count() ? nodeOf(item(ord).id) : null);

  let previousTop = 0;
  /** Has the page begin at `at`, with what is in sight held where it is. */
  const begin = (at: number) => {
    const restoring = waitingFile();
    // The live end can grow or collapse during the same flush. Only the
    // displacement of the row in view belongs to this page change.
    const held = anchor();
    const height = list.scrollHeight;
    extend(at);
    flush();
    const node = held && find(held.id, held.run, held.file);
    if (held && node) align(node, held);
    else list.scrollTop += list.scrollHeight - height;
    previousTop = list.scrollTop;
    if (restoring) restoring.top = list.scrollTop;
  };
  /** Adds the turns beyond an end of the page the reader is near, and lets
   *  go of as many at the other end once those are far off. */
  const fill = () => {
    if (travelling || list.scrollTop < 0 || fromBottom() < -1) return;
    // The page has come to the end of the session: it goes on with it.
    if (pinned && stop() !== null && attached()) setStop(null);
    if (from() > firstLoaded() && list.scrollTop < REACH) {
      begin(turnAt(source.before(from(), MORE_ITEMS)));
      const end = turnFrom(from() + MOST_ITEMS);
      const node = end < to() ? nodeAt(end) : null;
      if (!pinned && node && under(node) > list.clientHeight + 2 * REACH) setStop(end);
    } else if (to() < count() && fromBottom() < REACH) {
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
  const lastReply = (latestOnly = false) => {
    const recent = shown();
    for (let index = recent.length - 1; index >= 0; index--) {
      const item = recent[index];
      if (item.parent) continue;
      if (startsTurn(item)) return;
      if (item.body.kind === "agent" || item.body.kind === "notice" && item.body.level === "error") return item.id;
      if (latestOnly) return;
    }
  };
  const lastAnswer = () => {
    // Do not jump to an earlier progress message when live steps grow.
    const id = lastReply(content.views[sessionId]?.state === "running");
    return id ? nodeOf(id) : undefined;
  };
  const toEnd = () => {
    cancel();
    retryAnchor = undefined;
    source.latest();
    resume = saved.anchor = undefined;
    pinned = true;
    setAway(false);
    setStart(null);
    setStop(null);
    flush();
    readFromStart = lastAnswer()?.dataset.id;
    list.scrollTop = list.scrollHeight;
    previousTop = list.scrollTop;
  };
  const firstVisible = (nodes: ArrayLike<Element>, edge: number) => {
    let from = 0, to = nodes.length;
    while (from < to) {
      const mid = (from + to) >>> 1;
      if (nodes[mid].getBoundingClientRect().bottom <= edge) from = mid + 1;
      else to = mid;
    }
    return from;
  };
  // Off-screen passages have estimated heights. Restore the visible
  // passage itself, even if the preceding ones haven't been wrapped yet.
  const passages = (node: HTMLElement) => node.dataset.kind === "agent"
    ? node.querySelector<HTMLElement>(":scope > .md") : null;
  const anchor = (): Anchor | undefined => {
    const edge = list.getBoundingClientRect().top;
    for (const node of list.querySelectorAll<HTMLElement>(".chat-column > :is([data-id], [data-run], [data-summary])")) {
      const box = node.getBoundingClientRect();
      if (box.bottom <= edge || !box.height) continue;
      if (node.dataset.summary) {
        const files = node.querySelectorAll<HTMLElement>("[data-change]");
        const file = files[firstVisible(files, edge)];
        return { id: node.dataset.summary, file: file?.dataset.change ?? "", fileEnd: item(count() - 1)?.id,
          offset: under(file ?? node) };
      }
      const id = (node.dataset.run ?? node.dataset.id)!;
      const saved: Anchor = { id, offset: box.top - edge, run: !!node.dataset.run, page: source.pageAt(id) };
      const pages = box.top < edge && passages(node)?.children;
      if (pages && pages[0]?.classList.contains("passage")) {
        const index = firstVisible(pages, edge);
        if (pages[index]) saved.passage = { index, offset: under(pages[index]) };
      }
      return saved;
    }
  };
  let frame = 0;
  let heldTop = -1;
  const capture = () => {
    if (!resume && !travelling && list.clientHeight) {
      // Lazy layout can temporarily put a different passage under the
      // same scroll offset. Keep the original target until the reader moves.
      if (!pinned && saved.anchor && list.scrollTop === heldTop) return;
      saved.anchor = pinned ? undefined : waitingFile()?.anchor ?? anchor();
      heldTop = list.scrollTop;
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
  // The scroll range can shrink during entrance motion, even between
  // a scroll event and its animation frame. A clamp at the new end
  // leaves the saved file in place.
  const waitingFile = () => pendingFile && (pendingFile.top === list.scrollTop ||
    pendingFile.top > list.scrollTop && Math.abs(fromBottom()) <= 1) ? pendingFile : undefined;
  const find = (id: string, run?: boolean, file?: string) => {
    if (file !== undefined) {
      const group = list.querySelector<HTMLElement>('[data-summary="' + CSS.escape(id) + '"]');
      if (group) return group.querySelector<HTMLElement>('[data-change="' + CSS.escape(file) + '"]') ?? group;
    }
    const head = () => list.querySelector<HTMLElement>('[data-run="' + CSS.escape(id) + '"]');
    return run ? head() ?? nodeOf(id) : nodeOf(id) ?? head();
  };
  const align = (node: HTMLElement, saved: Anchor) => {
    const passage = saved.passage;
    const part = passage && passages(node)?.children[passage.index];
    if (passage && part instanceof HTMLElement && part.classList.contains("passage")) {
      // A deep offset may exceed the estimated height. Measure this one
      // passage before scrolling so it cannot land in the next one.
      part.style.contentVisibility = "visible";
      list.scrollTop += under(part) - passage.offset;
    } else list.scrollTop += under(node) - saved.offset;
  };
  const earlier = () => firstLoaded() > 0 && from() === firstLoaded();
  const later = () => !source.reachesLive() && to() === count();
  type Direction = "up" | "down" | "seek";
  const [pending, setPending] = createSignal<Direction>();
  const [blocked, setBlocked] = createSignal<Direction | "limit">();
  const manual = (side: "up" | "down") =>
    !synchronized(sessionId) || blocked() === side || blocked() === "seek" || side === "down" && blocked() === "limit";
  let request: AbortController | undefined;
  let retryPrompt: number | undefined;
  const cancel = () => {
    retryPrompt = undefined;
    request?.abort();
    request = undefined;
    setPending(undefined);
    setBlocked(undefined);
  };
  const fetchPage = async (cursor: HistoryCursor, side: Direction) => {
    cancel();
    const current = request = new AbortController();
    setPending(side);
    try {
      const apply = await source.load(cursor, current.signal, side === "seek");
      if (request !== current || !list?.isConnected) return;
      if (!apply && side !== "seek") setBlocked(side);
      return apply;
    } catch {
      if (request === current) setBlocked(side);
    } finally {
      if (request === current) {
        request = undefined;
        setPending(undefined);
      }
    }
  };
  // Measure at arrival. The reader may have scrolled a long way while
  // the data was in flight. Never jump back to the request's old anchor.
  const more = async (side: "up" | "down", clicked = false) => {
    const up = side === "up";
    if (request || (!clicked && manual(side)) || !(up ? earlier() : later())) return;
    const edge = up ? firstLoaded() : source.end();
    const apply = await fetchPage(up ? { before: edge } : { from: edge }, side);
    if (!apply || !list.isConnected || !(up ? earlier() : later()) || edge !== (up ? firstLoaded() : source.end())) return;
    const held = anchor();
    const at = from();
    const last = to();
    if (clicked) {
      pinned = false;
      setAway(true);
    }
    const keep = !clicked && !up && held ? position(held.id) : undefined;
    if (apply(keep) === "limit") {
      setBlocked("limit");
      return;
    }
    if (up) {
      extend(edge - 1);
      setStop(last);
    } else {
      extend(at);
      setStop(edge + MORE_ITEMS);
    }
    flush();
    const node = held && find(held.id, held.run, held.file);
    if (held && node) align(node, held);
    if (clicked) list.scrollTop += (up ? -1 : 1) * Math.round(list.clientHeight * .75);
    remember();
    scheduleFill();
  };
  const seek = async (id: string | number, cursor?: HistoryCursor, wanted = () => true) => {
    cancel();
    const loaded = () => typeof id === "number" ? ownPrompt(item(id)) : position(id) !== undefined;
    if (loaded()) return true;
    const recent = content.views[sessionId]?.start ?? 0;
    if (typeof id === "number" ? id >= recent : itemPosition(sessionId, id) !== undefined) {
      source.latest();
    } else {
      if (!recent) return false;
      let apply = await fetchPage(typeof id === "number" ? { from: id } : cursor ?? { around: id }, "seek");
      // A rewind may have removed the old edge and kept the message.
      if (typeof id === "string" && apply === false && cursor && !("around" in cursor) && wanted()) {
        apply = await fetchPage({ around: id }, "seek");
      }
      if (!wanted() || !list.isConnected) return;
      if (!apply) {
        if (typeof id === "number" && (apply === false || blocked() === "seek")) {
          retryPrompt = id;
          setBlocked("seek");
        }
        return apply;
      }
      apply();
    }
    pinned = false;
    setAway(true);
    setStart(null);
    setStop(null);
    flush();
    return loaded();
  };
  const preserve = (moreFiles = false) => {
    if (!list || pinned || travelling || !list.isConnected) return;
    const current = list.scrollTop;
    // The file list can arrive later than its turn. Only return to the
    // saved file if the reader has not moved during the Git query.
    const pending = waitingFile();
    const before = pending?.anchor ?? anchor();
    if (!before) return;
    requestAnimationFrame(() => {
      const after = find(before.id, before.run, before.file);
      if (pending && moreFiles && before.file && after?.dataset.change !== before.file) return;
      if (pendingFile === pending) pendingFile = undefined;
      if (pinned || travelling || !list.isConnected || list.scrollTop !== (pending?.top ?? current)) return;
      if (after) align(after, before);
    });
  };
  const onScroll = () => {
    if (!list.clientHeight || resume && (saved.anchor || content.views[sessionId]?.loaded)) return;
    // Transforms during the entrance animation can round overflow up by
    // one pixel without triggering another ResizeObserver callback.
    const moved = Math.abs(list.scrollHeight - seen) <= 1 && list.clientHeight === viewportHeight;
    const direction = list.scrollTop - previousTop;
    if (pendingFile?.top === previousTop && direction < 0 && waitingFile()) {
      pendingFile.top = previousTop = heldTop = list.scrollTop;
      return;
    }
    previousTop = list.scrollTop;
    // A small upward gesture must win even if a stream update changed
    // the height in the same frame. Only approach the tail from above.
    if (direction < 0 && fromBottom() > 1) pinned = false;
    else if (moved && direction > 0) {
      const atEnd = attached() && fromBottom() < AT_BOTTOM;
      // The reader reached this reply themselves. A resize after trimming
      // history or loading an image must not take them back to its start.
      if (atEnd && !pinned) readFromStart = lastReply();
      pinned = atEnd;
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
    if (!pinned && moved && !travelling) {
      if (direction < 0 && list.scrollTop < REACH) void more("up");
      if (direction > 0 && fromBottom() < REACH) void more("down");
    }
  };
  // A late child edit may close the turn without rendering a row.
  // Use the nearest visible message or folded group in that turn.
  const renderedEnd = (end: number) => {
    const first = promptAt(end);
    const rows = list.querySelectorAll<HTMLElement>(".chat-column > :is([data-id], [data-run])");
    for (let i = rows.length - 1; i >= 0; i--) {
      const { id, run } = rows[i].dataset;
      const at = position(run ?? id!);
      if (at !== undefined && at >= first && at <= end) return rows[i];
    }
  };
  const bring = (itemId: string, place: (found: HTMLElement, was: boolean) => void, reveal?: Reveal, saved?: Anchor) => {
    const ord = position(itemId) ?? -1;
    if (!saved && ord >= 0) cancel();
    const parents: ViewItem[] = [];
    let root = ord;
    if (ord >= 0 && reveal && !needsReply(item(ord))) {
      // Nested work can arrive long after the turn containing its card.
      while (item(root)?.parent) {
        const parent = position(item(root).parent!);
        if (parent === undefined || parent >= root) break;
        parents.push(item(parent));
        root = parent;
      }
    }
    // A later turn can replace the summary while the reader is away.
    // Locate the original turn by its last row if its prompt was clipped.
    if (saved?.file !== undefined) {
      const at = ord >= 0 ? ord : saved.fileEnd && position(saved.fileEnd);
      if (typeof at !== "number" && editTurn() !== itemId) return false;
      root = (typeof at === "number" ? starts()[lowerBound(starts(), at + 1)] ?? count() : count()) - 1;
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
      (root >= 0 && saved?.file !== undefined ? renderedEnd(root) ?? list.firstElementChild as HTMLElement : null);
    if (!found) return false;
    resume = undefined;
    pinned = false;
    place(found, was);
    previousTop = list.scrollTop;
    onScroll();
    if (!travelling) scheduleFill();
    return true;
  };
  const toTurn = async (ord: number) => {
    const epoch = content.views[sessionId]?.epoch;
    if (!await seek(ord) || epoch !== content.views[sessionId]?.epoch || !list.isConnected || !ownPrompt(item(ord))) return;
    bring(item(ord).id, (found, was) => {
      const distance = under(found) - 12;
      const top = list.scrollTop + distance;
      // Even adjacent prompts can be separated by many screens of output.
      if (!was || calm.matches || Math.abs(distance) > list.clientHeight) return void (list.scrollTop = top);
      travelling = true;
      const arrived = () => {
        list.removeEventListener("scrollend", arrived);
        window.clearTimeout(late);
        travelling = false;
        scheduleFill();
      };
      // Where nothing says that a scroll has ended, it has after a while.
      const late = window.setTimeout(arrived, 1200);
      list.addEventListener("scrollend", arrived);
      list.scrollTo({ top, behavior: "smooth" });
    });
  };
  // Resuming a pane can wait on a history page whose arrival does not
  // change the column height, for example a collapsed run of tools.
  const [waiting, setWaiting] = createSignal("");
  let resize: (() => void) | undefined;
  let locating: string | undefined;
  let retryAnchor: Anchor | undefined;
  const retry = () => {
    if (retryPrompt !== undefined) return void toTurn(retryPrompt);
    if (!retryAnchor) return;
    cancel();
    resume = retryAnchor;
    retryAnchor = undefined;
    requestAnimationFrame(() => resize?.());
  };
  // A natural scroll back to the bottom leaves joined history mounted.
  // If compaction opens a gap underneath it, keep following live output.
  createEffect(() => content.views[sessionId]?.start, () => {
    if (pinned && !source.reachesLive()) source.latest();
  });
  // Remember the anchor even across the unloaded interval of a cold
  // resync. A surviving message keeps its ID when the window moves.
  createEffect(() => {
    const view = content.views[sessionId];
    return view?.loaded ? view.epoch + ":" + view.earlier : undefined;
  }, (current) => {
    if (pinned || travelling || !saved.anchor) return;
    if (!resume && (!current || itemPosition(sessionId, saved.anchor.id) === undefined &&
        (position(saved.anchor.id) === undefined || !saved.anchor.page))) resume = saved.anchor;
    if (!current || !resume) return;
    const frame = requestAnimationFrame(() => resize?.());
    return () => cancelAnimationFrame(frame);
  });
  createEffect(() => {
    const id = waiting();
    if (!id) return;
    const current = content.views[sessionId];
    void current?.rev;
    return position(id) !== undefined || !current?.syncing && (resume?.file === undefined || editTurn() !== undefined);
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
      if (!list?.clientHeight || resume) return;
      fill();
      // A seek may land on a short page with no room for a downward
      // scroll. Continue in place without making the reader jump to live.
      if (!travelling && later() && fromBottom() < AT_BOTTOM) void more("down");
    });
  };
  // Filtered pages and an unchanged reconnect can leave a reader at the
  // edge without triggering another scroll or ResizeObserver callback.
  createEffect(() => [from(), to(), later() && synchronized(sessionId), pending()], scheduleFill);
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
        const { id, file } = saved;
        const locator = file !== undefined && position(id) === undefined ? saved.fileEnd ?? id : id;
        if (position(locator) === undefined && (file === undefined || editTurn() !== id)) {
          if (content.views[sessionId]?.syncing || file !== undefined && editTurn() === undefined) {
            setWaiting(locator);
            return;
          }
          if (content.views[sessionId]?.start && !blocked()) {
            if (locating !== locator) {
              locating = locator;
              void seek(locator, saved.page, () => resume === saved).then((found) => {
                locating = undefined;
                if (resume !== saved || !resize) return;
                if (!found) {
                  if (blocked() === "seek") retryAnchor = saved;
                  resume = undefined;
                  pinned = true;
                  setAway(false);
                }
                resize();
              });
            }
            return;
          }
        }
        resume = undefined;
        setWaiting("");
        pinned = true;
        const restored = bring(id, (found) => {
          const body = saved.passage && passages(found);
          if (body?.getAttribute("aria-busy") === "true" &&
              !body.children[saved.passage!.index]?.matches(".passage:not(.reserved)")) {
            resume = saved;
            return;
          }
          align(found, saved);
          heldTop = list.scrollTop;
          if (file !== undefined && !found.closest("[data-summary]")) {
            pendingFile = { anchor: saved, top: list.scrollTop };
          }
        }, saved.run || saved.file !== undefined ? undefined : reveal, saved);
        if (!restored && file !== undefined) {
          pendingFile = undefined;
          toEnd();
        }
      } else if (!pinned && !travelling && heldTop === list.scrollTop && saved.anchor && !pendingFile) {
        const node = find(saved.anchor.id, saved.anchor.run, saved.anchor.file);
        if (node) {
          align(node, saved.anchor);
          previousTop = heldTop = list.scrollTop;
        }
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
          previousTop = list.scrollTop;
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
    // The last group can replace a placeholder without resizing the column.
    const settled = () => { if (resume?.passage) resize?.(); };
    list.addEventListener("prose-ready", settled);
    watcher.observe(list);
    watcher.observe(list.firstElementChild!);
    return () => {
      if (frame) capture();
      resize = undefined;
      cancel();
      watcher.disconnect();
      list.removeEventListener("prose-ready", settled);
      cancelAnimationFrame(frame);
      cancelAnimationFrame(fillFrame);
    };
  };

  return { turns: source.prompts, activeAgents: source.activeAgents, item, shown, parts: () => page().parts, attached, lastReply, away, watch, onScroll, preserve,
    hold: () => (pinned = false), toEnd, bring, toTurn, position, facts: source.facts, answer: source.answer,
    children: source.children, toolActivity: source.toolActivity, earlier, later, more, pending, blocked, manual, seek, retry };
}
