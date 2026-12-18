// One scale for the whole conversation. The marks are samples, while the
// pointer, wheel and keyboard address the actual turn numbers.
import { createEffect, createMemo, createSignal, For, onSettled, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { touch } from "../lib/device";
import { lowerBound } from "../lib/list";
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
  // Match the page before its first layout. Starting every rail at zero
  // animates across the entire thread each time the user switches tabs.
  const turnAt = (ord: number) => Math.max(0, lowerBound(props.turns, ord + 1) - 1);
  const [active, setActive] = createSignal(untrack(() => turnAt(props.initialOrd ?? Infinity)));
  // A late index page can prepend many positions while a finger is down.
  // Keep the selected ordinal stable through that change.
  const [target, setTarget] = createSignal<number | null>(null);
  const hover = () => target() === null ? null : turnAt(target()!);
  const setHover = (at: number | null) => setTarget(at === null ? null : props.turns[at]);
  const [fine, setFine] = createSignal(false);
  const [height, setHeight] = createSignal(342);
  const last = () => props.turns.length - 1;
  const clamp = (index: number) => Math.max(0, Math.min(index, last()));
  const marks = createMemo(() => Math.max(2, Math.min(25, props.turns.length, Math.floor(height() / 12))));
  const span = createMemo(() => Math.round(Math.min(marks() * (touch ? 28 : 20), height())));
  const pitch = () => span() / marks();
  // Keep the exact turn for navigation. Highlight the nearest sampled tick.
  const slot = (index: number) => Math.round(clamp(index) * (marks() - 1) / Math.max(1, last()));
  const offset = (tick: number) => Math.round((tick + .5) * pitch());
  const current = () => clamp(hover() ?? active());
  const selected = createMemo(() => slot(active()));
  const preview = createMemo(() => hover() === null ? null : slot(current()));
  const cardY = () => offset(preview() ?? selected());
  const dense = () => props.turns.length > marks();
  // Hover stretches only the nearest few marks, even on a very long thread.
  const ticks = createMemo(() => Array.from({ length: marks() }, (_, i) => i));
  const scale = (index: number) => {
    const hit = preview();
    const distance = hit === null ? Infinity : Math.abs(index - hit);
    const base = dense() && index % 4 && index !== marks() - 1 ? 5 : 8;
    return Math.max(index === selected() ? 16 : 0, base + (20 - base) * Math.max(0, 1 - distance / 3) ** 2);
  };

  // Look only at mounted messages, then locate the turn by ordinal.
  const find = () => {
    const list = props.list();
    const box = list.getBoundingClientRect();
    if (box.height) setHeight(Math.min(342, box.height * 0.72));
    if (props.attached && list.scrollHeight - list.scrollTop - list.clientHeight < 4) return setActive(last());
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
    setActive(turnAt(ord));
  };
  let frame = 0;
  const later = () => {
    frame ||= requestAnimationFrame(() => {
      frame = 0;
      find();
    });
  };
  let drag: { x: number; y: number; at: number; fineY?: number; anchor: number } | undefined;
  const under = (event: PointerEvent) => {
    const y = event.clientY - rail.getBoundingClientRect().top - pitch() / 2;
    return clamp(Math.round(y / (span() - pitch()) * last()));
  };
  const point = (event: PointerEvent): number | null => {
    if (!drag) return under(event);
    const delta = event.clientX - drag.x;
    if (delta > (dense() ? 168 : 36) || delta < -36) return null;
    // Move right to change the scale without losing the chosen turn.
    if (dense() && delta >= 30) {
      if (drag.fineY === undefined) {
        drag.fineY = event.clientY;
        setFine(true);
      }
      return clamp(turnAt(drag.anchor) + Math.round((event.clientY - drag.fineY) / (touch ? 13 : 8)));
    }
    if (drag.fineY !== undefined) {
      drag.fineY = undefined;
      setFine(false);
    }
    const at = Math.abs(event.clientY - drag.y) < 2 ? turnAt(drag.at) : under(event);
    drag.anchor = props.turns[at];
    return at;
  };
  const clear = () => {
    drag = undefined;
    setFine(false);
    setHover(null);
  };
  const jump = (at: number) => {
    clear();
    setActive(clamp(at));
    props.onGo(props.turns[clamp(at)]);
  };
  const key = (event: KeyboardEvent) => {
    const at = current();
    switch (event.key) {
      case "Home": jump(0); break;
      case "End": jump(last()); break;
      case "ArrowUp": jump(at - 1); break;
      case "ArrowDown": jump(at + 1); break;
      case "PageUp": jump(at - 10); break;
      case "PageDown": jump(at + 10); break;
      case "Enter": jump(at); break;
      case "Escape": clear(); break;
      default: return;
    }
    event.preventDefault();
    event.stopPropagation();
  };
  onSettled(() => {
    const list = props.list();
    const wheel = (event: WheelEvent) => {
      if (!event.deltaY || event.ctrlKey || event.metaKey) return;
      event.preventDefault();
      setHover(clamp(current() + Math.sign(event.deltaY)));
    };
    rail.addEventListener("wheel", wheel, { passive: false });
    list.addEventListener("scroll", later, { passive: true });
    // The initial resize already has the page's position for the first paint.
    const observer = new ResizeObserver(find);
    observer.observe(list);
    observer.observe(list.firstElementChild!);
    return () => {
      rail.removeEventListener("wheel", wheel);
      list.removeEventListener("scroll", later);
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  });
  createEffect(() => [props.turns, props.attached], later, { defer: true });
  return (
    <>
      <div class="turn-rail" ref={rail} role="slider" tabindex="0" aria-label={t.chat.turns}
        aria-orientation="vertical" aria-valuemin="1" aria-valuemax={props.turns.length} aria-valuenow={current() + 1}
        aria-valuetext={t.chat.turnAt(current() + 1, props.turns.length)}
        aria-description={dense() ? t.chat.precise : undefined}
        style={{ height: `${span()}px` }}
        onKeyDown={key} onBlur={clear}
        onPointerDown={(event) => {
          if (event.button || !event.isPrimary) return;
          rail.setPointerCapture(event.pointerId);
          const at = hover() ?? under(event);
          drag = { x: event.clientX, y: event.clientY, at: props.turns[at], anchor: props.turns[at] };
          setHover(at);
        }}
        onPointerMove={(event) => {
          if (event.isPrimary && (event.pointerType === "mouse" || drag)) setHover(point(event));
        }}
        onPointerUp={(event) => {
          if (!drag || !rail.hasPointerCapture(event.pointerId)) return;
          const hit = point(event);
          rail.releasePointerCapture(event.pointerId);
          if (hit === null) clear();
          else jump(hit);
        }}
        onPointerCancel={clear} onLostPointerCapture={clear}
        onPointerLeave={() => { if (!drag) clear(); }}
      >
        <div class="turn-ticks" aria-hidden="true">
          <For each={ticks()}>{(i) => (
            <i class={{ "turn-thread": selected() === i, "turn-tip": preview() === i }}
              style={{ top: `${offset(i)}px`, transform: `scaleX(${scale(i)})` }} />
          )}</For>
        </div>
      </div>
      <Show when={hover() !== null}>
        <div class="turn-card" style={{ top: `calc(50% + ${cardY() - span() / 2}px)`,
          transform: `translateY(-${cardY() / span() * 100}%)` }} aria-hidden="true">
          <div class="turn-index">
            <b class="mono">{current() + 1} / {props.turns.length}</b>
            <Show when={dense()}><small>{fine() ? t.chat.preciseActive : t.chat.precise}</small></Show>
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
