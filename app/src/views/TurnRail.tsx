// The user's messages as ticks down the left edge of a session: where the
// reader is, what each message said, and a way to get to it.

import { createEffect, createSignal, For, onSettled, Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import type { ViewItem } from "../state/sessions";
import { t } from "../strings";

const calm = window.matchMedia("(prefers-reduced-motion: reduce)");

/** One tick per message of the user, the one in view longer. A tick under
 *  the pointer shows its message and how the answer starts; a click goes
 *  there. `list` is what scrolls: each message in it carries its id as
 *  `data-id`. `onJump` is told before the list is moved. */
export function TurnRail(props: {
  turns: ViewItem[];
  list: () => HTMLElement;
  answer: (turn: ViewItem) => string;
  onJump: () => void;
}): JSX.Element {
  const [active, setActive] = createSignal(0);
  const [hover, setHover] = createSignal<number | null>(null);
  const [cardTop, setCardTop] = createSignal(0);
  let rail!: HTMLElement;
  let card: HTMLDivElement | undefined;
  const text = (turn: ViewItem) => (turn.body.kind === "user" ? turn.body.text : "");
  const node = (turn: ViewItem) => props.list().querySelector<HTMLElement>(`[data-id="${CSS.escape(turn.id)}"]`);

  // The message in view: the last one that has reached the top of the list,
  // so the one whose answer is being read. At the very end it is the last.
  const find = () => {
    const list = props.list();
    const box = list.getBoundingClientRect();
    const line = box.top + Math.max(32, box.height * 0.08);
    let at = 0;
    props.turns.forEach((turn, index) => {
      const shown = node(turn);
      if (shown && shown.getBoundingClientRect().top <= line) at = index;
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
    window.addEventListener("resize", later);
    return () => {
      list.removeEventListener("scroll", later);
      window.removeEventListener("resize", later);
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

  const go = (turn: ViewItem) => {
    const shown = node(turn);
    if (!shown) return;
    const list = props.list();
    props.onJump();
    const top = list.scrollTop + shown.getBoundingClientRect().top - list.getBoundingClientRect().top - 12;
    list.scrollTo({ top, behavior: calm.matches ? "auto" : "smooth" });
  };

  return (
    <>
      <nav class="turn-rail" ref={rail} aria-label={t.chat.turns} onPointerLeave={() => setHover(null)}>
        <For each={props.turns}>
          {(turn, at) => (
            <button
              type="button"
              tabindex="-1"
              class={{ "turn-tick": true, on: at() === active() }}
              aria-label={text(turn)}
              onPointerEnter={() => setHover(at())}
              onClick={() => go(turn)}
            />
          )}
        </For>
      </nav>
      <Show when={hover() !== null && props.turns[hover()!]}>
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
