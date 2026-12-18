import { createEffect, createMemo, createSignal, For, onSettled, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { touch } from "../lib/device";
import { lowerBound } from "../lib/list";
import { railIndex, railWindow, revealTick } from "../lib/turnRail";
import type { ViewItem } from "../state/sessions";
import { t } from "../strings";

function text(turn: ViewItem) {
  if (turn.body.kind !== "user") return "";
  const { attachments, text } = turn.body;
  let label = text.slice(0, 240);
  for (const file of attachments) {
    if (file.marker) label = label.replaceAll(file.marker, () => `〔${file.name}〕`);
  }
  return label || attachments.map((file) => file.name).join(", ");
}

export function TurnRail(props: {
  turns: number[];
  initialOrd?: number;
  attached: boolean;
  item: (ord: number) => ViewItem | undefined;
  list: () => HTMLElement;
  answer: (turn: ViewItem) => string;
  onGo: (ord: number) => void;
}): JSX.Element {
  let rail!: HTMLDivElement;
  const pitch = touch ? 28 : 18;
  const count = () => props.turns.length;
  const last = () => count() - 1;
  const clamp = (index: number) => Math.max(0, Math.min(index, last()));
  const turnAt = (ord: number) => Math.max(0, lowerBound(props.turns, ord + 1) - 1);
  // History may prepend prompts during a preview. Track ordinals, not slots.
  const [active, setActive] = createSignal(untrack(() => props.initialOrd ?? Infinity));
  const [target, setTarget] = createSignal<number | null>(null);
  const selected = createMemo(() => turnAt(active()));
  const preview = createMemo(() => target() === null ? null : turnAt(target()!));
  const current = () => preview() ?? selected();
  const [height, setHeight] = createSignal(342);
  const span = createMemo(() => Math.min(count(), Math.max(2, Math.floor(height() / pitch))) * pitch);
  const [top, setTop] = createSignal(0);
  const ticks = createMemo(() => railWindow(count(), pitch, span(), top()));
  const offset = (index: number) => (index + .5) * pitch;
  const cardY = () => Math.max(0, Math.min(span(), offset(current()) - top()));
  const scale = (index: number) => {
    const hit = preview();
    const distance = hit === null ? Infinity : Math.abs(index - hit);
    return Math.max(index === selected() ? 16 : 0, 8 + 12 * Math.max(0, 1 - distance / 3) ** 2);
  };
  const scroll = (y: number) => {
    rail.scrollTop = y;
    setTop(rail.scrollTop);
  };
  const reveal = (index: number) => scroll(revealTick(count(), pitch, span(), rail.scrollTop, index));

  // Look only at mounted messages, then locate the turn by ordinal.
  const find = () => {
    const list = props.list();
    const box = list.getBoundingClientRect();
    if (box.height) setHeight(box.height * .72);
    if (props.attached && list.scrollHeight - list.scrollTop - list.clientHeight < 4) {
      return setActive(props.turns[last()]);
    }
    const line = box.top + Math.max(32, box.height * 0.08);
    let ord = -1;
    for (const node of list.querySelectorAll<HTMLElement>('.item[data-kind="user"]')) {
      if (node.getBoundingClientRect().top > line) {
        if (ord < 0) ord = Number(node.dataset.ord) - 1;
        break;
      }
      ord = Number(node.dataset.ord);
    }
    // A long answer may occupy a page with its prompt already unmounted.
    if (ord < 0) ord = Number(list.querySelector<HTMLElement>(".chat-column > [data-ord]")?.dataset.ord ?? 0);
    setActive(props.turns[turnAt(ord)]);
  };
  let frame = 0;
  const later = () => {
    frame ||= requestAnimationFrame(() => {
      frame = 0;
      find();
    });
  };
  let pointerY: number | undefined;
  let drag: { x: number; y: number; ord: number } | undefined;
  const under = (y: number) => railIndex(count(), pitch, y - rail.getBoundingClientRect().top + rail.scrollTop);
  const previewAt = (y: number) => setTarget(props.turns[under(y)]);
  const clear = () => {
    pointerY = undefined;
    drag = undefined;
    setTarget(null);
  };
  const jump = (at: number) => {
    const index = clamp(at);
    const ord = props.turns[index];
    clear();
    setActive(ord);
    reveal(index);
    props.onGo(ord);
  };
  const key = (event: KeyboardEvent) => {
    const at = current();
    switch (event.key) {
      case "Home": jump(0); break;
      case "End": jump(last()); break;
      case "ArrowUp": jump(at - 1); break;
      case "ArrowDown": jump(at + 1); break;
      case "PageUp": jump(at - span() / pitch); break;
      case "PageDown": jump(at + span() / pitch); break;
      case "Enter": jump(at); break;
      case "Escape": clear(); break;
      default: return;
    }
    event.preventDefault();
    event.stopPropagation();
  };
  onSettled(() => {
    const list = props.list();
    reveal(selected());
    list.addEventListener("scroll", later, { passive: true });
    // The initial resize already has the page's position for the first paint.
    const observer = new ResizeObserver(find);
    observer.observe(list);
    observer.observe(list.firstElementChild!);
    return () => {
      list.removeEventListener("scroll", later);
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  });
  createEffect(() => [props.turns, props.attached], later, { defer: true });
  // Scrolling the rail is independent of reading. Follow a changed reading
  // position, but keep the row under the pointer stable as history arrives.
  let first = untrack(() => props.turns[0]);
  createEffect(() => [selected(), span(), props.turns[0]], ([index, , start]) => {
    const previous = first;
    first = start;
    if (start < previous) scroll(rail.scrollTop + lowerBound(props.turns, previous) * pitch);
    else if (!drag) reveal(index);
  });
  return (
    <>
      <div class="turn-rail" ref={rail} role="slider" tabindex="0" aria-label={t.chat.turns}
        aria-orientation="vertical" aria-valuemin="1" aria-valuemax={props.turns.length} aria-valuenow={current() + 1}
        aria-valuetext={t.chat.turnAt(current() + 1, props.turns.length)}
        aria-description={count() * pitch > span() ? t.chat.scrollTurns : undefined}
        style={{ height: `${span()}px` }}
        onKeyDown={key} onBlur={clear}
        onScroll={() => {
          setTop(rail.scrollTop);
          if (pointerY !== undefined) previewAt(pointerY);
        }}
        onPointerDown={(event) => {
          if (event.button || !event.isPrimary) return;
          rail.setPointerCapture(event.pointerId);
          const ord = props.turns[under(event.clientY)];
          drag = { x: event.clientX, y: event.clientY, ord };
          setTarget(ord);
        }}
        onPointerMove={(event) => {
          if (!event.isPrimary || (!drag && (event.buttons || event.pointerType !== "mouse"))) return;
          if (drag && Math.abs(event.clientX - drag.x) > 36) return clear();
          pointerY = event.clientY;
          previewAt(pointerY);
        }}
        onPointerUp={(event) => {
          if (!drag || !rail.hasPointerCapture(event.pointerId)) return;
          const dy = Math.abs(event.clientY - drag.y);
          const at = dy < 2 ? turnAt(drag.ord) : under(event.clientY);
          rail.releasePointerCapture(event.pointerId);
          if (event.pointerType === "touch" && dy > 6) clear();
          else jump(at);
        }}
        onPointerCancel={clear} onLostPointerCapture={clear}
        onPointerLeave={() => { if (!drag) clear(); }}
      >
        <div class="turn-ticks" aria-hidden="true" style={{ height: `${count() * pitch}px` }}>
          <For each={ticks()}>{(i) => (
            <i class={{ "turn-thread": selected() === i, "turn-tip": preview() === i }}
              style={{ top: `${offset(i)}px`, transform: `scaleX(${scale(i)})` }} />
          )}</For>
        </div>
      </div>
      <Show when={preview() !== null}>
        <div class="turn-card" style={{ top: `calc(50% + ${cardY() - span() / 2}px)`,
          transform: `translateY(-${cardY() / span() * 100}%)` }} aria-hidden="true">
          <div class="turn-index">
            <b class="mono">{current() + 1} / {props.turns.length}</b>
          </div>
          <Show when={props.item(props.turns[current()])} fallback={<span>{t.chat.earlier}</span>}>
            {(turn) => <>
              <strong>{text(turn())}</strong>
              <Show when={props.answer(turn())}>{(said) => <span>{said()}</span>}</Show>
            </>}
          </Show>
        </div>
      </Show>
    </>
  );
}
