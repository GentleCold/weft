// The user's messages as ticks down the left edge of a session: where the
// reader is, what each message said, and a way to get to it.

import { createEffect, createMemo, createSignal, For, onSettled, Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import type { ViewItem } from "../state/sessions";
import { t } from "../strings";

/** The rail has room for this many ticks. */
const TICKS = 40;

/** One tick per message of the user, the one in view longer; of a session
 *  with more messages than the rail has room for, the ones around the one
 *  in view. A tick under the pointer shows its message and how the answer
 *  starts; a click goes there. A finger slides along the rail instead: the
 *  card follows it, and lifting it goes to the message it shows. `list` is
 *  what scrolls: the messages on its page carry their ids as `data-id`,
 *  and the ones not on it come before those. `onGo` takes the list to a
 *  message. */
export function TurnRail(props: {
  turns: ViewItem[];
  list: () => HTMLElement;
  answer: (turn: ViewItem) => string;
  onGo: (turn: ViewItem) => void;
}): JSX.Element {
  const [active, setActive] = createSignal(0);
  const first = createMemo(() => Math.max(0, Math.min(active() - TICKS / 2, props.turns.length - TICKS)));
  const ticks = createMemo(() => props.turns.slice(first(), first() + TICKS));
  const [hover, setHover] = createSignal<number | null>(null);
  const [cardTop, setCardTop] = createSignal(0);
  let rail!: HTMLElement;
  let card: HTMLDivElement | undefined;
  // A message that is its attachments goes by their names.
  const text = (turn: ViewItem) => {
    if (turn.body.kind !== "user") return "";
    return turn.body.text || turn.body.attachments.map((file) => file.name).join(", ");
  };
  // The message in view: the last one that has reached the top of the list,
  // so the one whose answer is being read. At the very end it is the last.
  const find = () => {
    const list = props.list();
    const box = list.getBoundingClientRect();
    const line = box.top + Math.max(32, box.height * 0.08);
    const shown = new Map<string, HTMLElement>();
    for (const node of list.querySelectorAll<HTMLElement>('.item[data-kind="user"]')) shown.set(node.dataset.id!, node);
    let at = 0;
    let reached = false;
    props.turns.forEach((turn, index) => {
      const node = shown.get(turn.id);
      if (node) reached = true;
      if (node ? node.getBoundingClientRect().top <= line : !reached) at = index;
    });
    if (list.scrollHeight - list.scrollTop - list.clientHeight < 4) at = props.turns.length - 1;
    setActive(at);
  };
  let frame = 0;
  const later = () => {
    frame ||= requestAnimationFrame(() => {
      frame = 0;
      find();
    });
  };
  onSettled(() => {
    const list = props.list();
    list.addEventListener("scroll", later, { passive: true });
    // What is in view also changes without a scroll: an answer grows, a
    // step folds, the window is resized.
    const watcher = new ResizeObserver(later);
    watcher.observe(list);
    watcher.observe(list.firstElementChild!);
    return () => {
      list.removeEventListener("scroll", later);
      watcher.disconnect();
      cancelAnimationFrame(frame);
    };
  });
  createEffect(
    () => props.turns,
    () => later(),
  );

  // The card stands beside its tick, inside the pane.
  createEffect(hover, (at) => {
    const tick = at === null ? undefined : (rail.children[at] as HTMLElement | undefined);
    if (!tick || !card) return;
    const pane = rail.parentElement!;
    const center = tick.getBoundingClientRect().top + tick.offsetHeight / 2 - pane.getBoundingClientRect().top;
    const height = card.offsetHeight;
    setCardTop(Math.max(8, Math.min(center - height / 2, pane.clientHeight - height - 8)));
  });

  // The tick a finger is at, or null once it has slid off the rail to the
  // side: that is how a touch is taken back.
  const under = (event: PointerEvent): number | null => {
    if (event.clientX - rail.getBoundingClientRect().right > 56) return null;
    const ticks = [...rail.children];
    const at = ticks.findIndex((tick) => event.clientY < tick.getBoundingClientRect().bottom);
    return at < 0 ? ticks.length - 1 : at;
  };
  const sliding = (event: PointerEvent) => event.pointerType !== "mouse" && rail.hasPointerCapture(event.pointerId);
  // True from a finger's touch on. Lifting it goes to a message, and the
  // click the browser makes of the same touch must not go again: the ticks
  // have moved under the finger by then.
  let fingered = false;

  return (
    <>
      <nav
        class="turn-rail"
        ref={rail}
        aria-label={t.chat.turns}
        onPointerDown={(event) => {
          fingered = event.pointerType !== "mouse";
          if (!fingered) return;
          rail.setPointerCapture(event.pointerId);
          setHover(under(event));
        }}
        onPointerMove={(event) => sliding(event) && setHover(under(event))}
        onPointerUp={(event) => {
          if (!sliding(event)) return;
          const at = under(event);
          rail.releasePointerCapture(event.pointerId);
          setHover(null);
          if (at !== null) props.onGo(ticks()[at]);
        }}
        onPointerCancel={() => setHover(null)}
        onPointerLeave={() => setHover(null)}
      >
        <For each={ticks()}>
          {(turn, at) => (
            <button
              type="button"
              tabindex="-1"
              class={{ "turn-tick": true, on: at() === active() - first(), near: at() === hover() }}
              aria-label={text(turn)}
              onPointerEnter={(event) => event.pointerType === "mouse" && setHover(at())}
              onClick={() => fingered || props.onGo(turn)}
            />
          )}
        </For>
      </nav>
      <Show when={hover() !== null && ticks()[hover()!]}>
        {(turn) => (
          <div class="turn-card" ref={card} style={{ top: `${cardTop()}px` }} aria-hidden="true">
            <strong>{text(turn())}</strong>
            <Show when={props.answer(turn())}>{(said) => <span>{said()}</span>}</Show>
          </div>
        )}
      </Show>
    </>
  );
}
