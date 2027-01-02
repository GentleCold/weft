import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import { centre, col, directions, row, targets, type Soccer } from "../lib/soccer";
import {
  area, connect, diagonal, distance, extend, height, markLine, route, width, xOf, yOf, type Sprouts,
} from "../lib/sprouts";
import type { Paper } from "../lib/paper";
import { t } from "../strings";

const label = t.paper;
type BoardProps<T> = { board: T & Paper; blocked: boolean; hint?: number[]; play: (path: number[]) => void };
const input = (e: KeyboardEvent) =>
  !e.defaultPrevented && !e.isComposing && !e.ctrlKey && !e.metaKey && !e.altKey;

function point(svg: SVGSVGElement, e: PointerEvent) {
  return new DOMPoint(e.clientX, e.clientY).matrixTransform(svg.getScreenCTM()!.inverse());
}

const steps = ["ArrowUp", "e", "ArrowRight", "c", "ArrowDown", "z", "ArrowLeft", "q"];
const keys = ["8", "9", "6", "3", "2", "1", "4", "7"];
const direction = (e: KeyboardEvent) => Math.max(steps.indexOf(e.key.length === 1 ? e.key.toLowerCase() : e.key),
  keys.indexOf(e.key));
const offsets = [-width, 1 - width, 1, width + 1, width, width - 1, -1, -width - 1];
const field = Array.from({ length: 99 }, (_, i) => i + 9);

export function Pitch(props: BoardProps<Soccer>) {
  let svg!: SVGSVGElement;
  const b = () => props.board, ball = () => b().ball;
  const available = createMemo(() => props.blocked ? [] : targets(b()));
  const [aim, setAim] = createSignal<number>();
  let press: { id: number; board: Paper; swipe: boolean } | undefined;
  const target = (e: PointerEvent) => {
    const { x, y } = point(svg, e);
    const dx = x - col(ball()), dy = y - row(ball());
    if (Math.hypot(dx, dy) < .36) return;
    if (!press?.swipe && Math.max(Math.abs(dx), Math.abs(dy)) > 1.55) return;
    const dir = (Math.round(Math.atan2(dx, -dy) * 4 / Math.PI) + 8) % 8;
    const dest = ball() + directions[dir];
    if (available().includes(dest)) return dest;
  };
  const cancel = () => { press = undefined; setAim(undefined); };
  createEffect(b, cancel);
  const down = (e: PointerEvent) => {
    if (!e.isPrimary || e.button || props.blocked) return;
    const { x, y } = point(svg, e);
    svg.focus({ preventScroll: true });
    svg.setPointerCapture(e.pointerId);
    press = { id: e.pointerId, board: b(), swipe: Math.hypot(x - col(ball()), y - row(ball())) < .55 };
    setAim(target(e));
  };
  const up = (e: PointerEvent) => {
    if (press?.id !== e.pointerId || press.board !== b()) return;
    const dest = target(e);
    cancel();
    if (dest !== undefined) props.play([dest]);
  };
  const keydown = (e: KeyboardEvent) => {
    if (!input(e)) return;
    const i = direction(e);
    if (i === -1) return;
    e.preventDefault();
    const at = ball() + directions[i];
    if (!e.repeat && available().includes(at)) props.play([at]);
  };
  const aimAt = () => aim() ?? props.hint?.[0];
  const moves = createMemo(() => b().moves.map((_, i) => i));
  return <svg ref={svg} class="paper-pitch" viewBox="-0.55 -0.6 9.1 13.2" tabindex="0" role="application"
    aria-label={label.pitch + " · " +
      available().map(p => label.directions[directions.indexOf(p - ball())]).join("、")}
    onKeyDown={keydown} onPointerDown={down} onPointerMove={e => {
      if (press?.id === e.pointerId) setAim(target(e));
    }} onPointerUp={up} onLostPointerCapture={cancel} onPointerCancel={cancel}>
    <rect x="0" y="1" width="8" height="10" class="pitch-grass" />
    <path class="pitch-mid" d="M0 6H8M2.5 6a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0-3 0" />
    <path class="pitch-wall" d="M3 1H0V11H3M5 11H8V1H5" />
    <For each={[1, 2]}>{side =>
      <g data-player={side} transform={side === 1 ? undefined : "translate(8 12) rotate(180)"}>
        <path class="pitch-net" d="M3 1V0H5V1M3 .5H5M3.5 1V0M4 1V0M4.5 1V0" />
      </g>}
    </For>
    <For each={field}>{p => <circle cx={col(p)} cy={row(p)} r={p === centre ? ".095" : ".058"}
      class="pitch-spot" />}</For>
    <For each={moves()}>{i => {
      const a = () => i ? b().moves[i - 1]?.[0] ?? centre : centre;
      const z = () => b().moves[i]?.[0] ?? centre;
      return <g data-player={b().owners[i]}>
        <path d={`M${col(a())} ${row(a())}L${col(z())} ${row(z())}`} class="pitch-trail"
          data-last={i === b().moves.length - 1 || undefined} pathLength="1" />
      </g>;
    }}</For>
    <g data-player={b().winner ?? b().turn}>
      <For each={available()}>{p =>
        <circle class="pitch-target" cx={col(p)} cy={row(p)} r={p === aimAt() ? ".24" : ".145"} />}
      </For>
      <Show when={aimAt() !== undefined}>
        <path class="pitch-tip" d={`M${col(ball())} ${row(ball())}L${col(aimAt()!)} ${row(aimAt()!)}`} />
      </Show>
      <g class="pitch-ball" style={{ transform: `translate(${col(ball())}px, ${row(ball())}px)` }}>
        <circle r=".325" /><path d="M-.2-.045H.02V-.21H.105V.04H-.2ZM.2.1H-.04V.22H-.125V.06H.2Z" />
      </g>
      <Show when={b().chain || b().winner} keyed>{_step =>
        <circle class="pitch-wave" cx={col(ball())} cy={row(ball())} r=".42" />}
      </Show>
    </g>
  </svg>;
}

// Average small stair steps only in clear space. Pin the inserted dot,
// endpoints and narrow passages to keep the drawing aligned with hit tests.
export function stroke(line: number[], split = -1, board?: Sprouts) {
  if (!line.length) return "";
  const other = board?.occupied.slice();
  if (other) for (const p of line) other[p] = 0;
  const tight = (p: number) => other && (other[p - 1] || other[p + 1] || other[p - width] || other[p + width]);
  const xy = (x: number, y: number) => +x.toFixed(2) + " " + +y.toFixed(2);
  let x = xOf(line[0]), y = yOf(line[0]);
  let path = "M" + xy(x, y);
  for (let i = 1; i < line.length; i++) {
    const radius = tight(line[i]) ? 0 : Math.min(i, line.length - 1 - i, split < 0 ? 4 : Math.abs(split - i), 4);
    let a = 0, b = 0;
    for (let j = i - radius; j <= i + radius; j++) {
      a += xOf(line[j]);
      b += yOf(line[j]);
    }
    a /= 2 * radius + 1;
    b /= 2 * radius + 1;
    path += "Q" + xy(x, y) + " " + xy((a + x) / 2, (b + y) / 2);
    if (!radius) path += "L" + xy(a, b);
    x = a;
    y = b;
  }
  return path;
}

// Adjacent samples are legal dots. Keep the outer arcs within half the
// nearest spacing, including while the player is sliding a new marker.
export function dotScale(dots: number[], p: number) {
  let nearest = 25;
  for (const q of dots) if (p !== q) nearest = Math.min(nearest, distance(p, q));
  return Math.sqrt(nearest) / 5;
}

type DrawProps = BoardProps<Sprouts> & {
  draft?: number[]; preview: (path?: number[]) => void; status: (message: string) => void;
  pending: boolean; drawing: (busy: boolean) => void; redraw: () => void;
};
export function Garden(props: DrawProps) {
  const b = () => props.board;
  const [selected, select] = createSignal<number>();
  const [cursor, setCursor] = createSignal(0);
  const [ink, setInk] = createSignal<number[]>([]);
  const [manual, setManual] = createSignal(false);
  const [invalid, mark] = createSignal(false);
  let svg!: SVGSVGElement;
  let drag: { id: number; x: number; y: number; moved: boolean; line: number[]; board: Paper } | undefined;
  const sample = (e: PointerEvent) => {
    const { x, y } = point(svg, e);
    return Math.max(0, Math.min(width - 1, Math.round(x))) +
      width * Math.max(0, Math.min(height - 1, Math.round(y)));
  };
  const near = (p: number) => {
    let best = 21, found: number | undefined;
    for (const dot of b().dots) {
      const d = distance(p, dot);
      if (b().lives[dot] && d < best) { found = dot; best = d; }
    }
    return found;
  };
  const clearLine = () => {
    drag = undefined;
    setInk([]);
    setManual(false);
    mark(false);
    select(undefined);
  };
  const reset = () => {
    clearLine();
    props.drawing(false);
  };
  createEffect(b, () => { clearLine(); setCursor(0); });
  createEffect(() => props.pending, active => { if (!active) clearLine(); });
  function show(path?: number[]) {
    reset();
    props.preview(path);
    props.status(path ? "" : label.blocked);
  }
  function choose(at: number, keyboard = false) {
    const start = selected();
    if (!b().lives[at]) return props.status(label.full);
    if (start !== undefined) return show(route(b(), start, at));
    props.drawing(true);
    select(at);
    props.status(keyboard ? label.endKeys : label.end);
  }
  function place(offset: number) {
    const draft = props.draft;
    if (draft) props.preview([Math.min(draft.length - 3, Math.max(1, offset)), ...draft.slice(1)]);
  }
  function slide(p: number) {
    const draft = props.draft!;
    let at = 2;
    for (let i = 3; i < draft.length - 1; i++) if (distance(p, draft[i]) < distance(p, draft[at])) at = i;
    if (distance(p, draft[at]) < 36) place(at - 1);
  }
  const down = (e: PointerEvent) => {
    if (props.blocked || !e.isPrimary || e.button) return;
    svg.focus({ preventScroll: true });
    const p = sample(e);
    if (props.draft) {
      svg.setPointerCapture(e.pointerId);
      slide(p);
      return;
    }
    const a = near(p);
    props.status("");
    if (manual()) reset();
    if (a === undefined) { reset(); return; }
    svg.setPointerCapture(e.pointerId);
    props.drawing(true);
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false, line: [a], board: b() };
  };
  function follow(line: number[], p: number) {
    if (line.length >= area + 1) return;
    const tail = [line.at(-1)!];
    extend(tail, p);
    for (const cell of tail.slice(1)) {
      if (line.at(-2) === cell) line.pop();
      else line.push(cell);
    }
  }
  function intersects(line: number[], end?: number) {
    const visited = new Set<number>(), crossed = new Set<number>();
    return line.some((at, i) => {
      const square = i ? diagonal(line[i - 1], at) : -1;
      if (square >= 0) {
        if (b().diagonals[square] || crossed.has(square)) return true;
        crossed.add(square);
      }
      const blocked = visited.has(at) || b().occupied[at];
      visited.add(at);
      return !!blocked && i > 0 && (i < line.length - 1 || at !== end);
    });
  }
  const moved = (e: PointerEvent) => drag &&
    Math.hypot(e.clientX - drag.x, e.clientY - drag.y) >= (e.pointerType === "touch" ? 7 : 3);
  const move = (e: PointerEvent) => {
    if (!svg.hasPointerCapture(e.pointerId)) return;
    const p = sample(e);
    if (props.draft) return slide(p);
    if (drag?.id !== e.pointerId) return;
    if (moved(e)) drag.moved = true;
    const line = drag.line;
    follow(line, p);
    mark(intersects(line, near(p)));
    setInk(line.slice());
  };
  const up = (e: PointerEvent) => {
    if (!drag || drag.id !== e.pointerId) return;
    const { line, board } = drag;
    const small = !drag.moved && !moved(e);
    drag = undefined;
    setInk([]);
    mark(false);
    if (board !== b() || props.blocked) return reset();
    const start = line[0], p = sample(e), z = near(p);
    // Never snap a small wobble into a triangle. A deliberately traced
    // short loop must return to the actual dot, even on a narrow board.
    const tap = small || z === start && line.length < 5;
    if (tap && (p !== start || line.length < 3)) return choose(start);
    if (z === undefined) return show();
    follow(line, z);
    const path = markLine(b(), line);
    if (connect(b(), path)) show(path);
    else if (tap) choose(start);
    else show();
  };
  function steer(i: number) {
    const line = ink(), from = line.at(-1)!;
    if (i === -1) {
      if (line.length > 1) setInk(line.slice(0, -1));
    } else {
      if (line.length > 1 && b().lives[from]) return;
      const to = from + offsets[i], next = [...line, to];
      if (to < 0 || to >= area || distance(from, to) > 2 || intersects(next, b().lives[to] ? to : undefined) ||
          b().lives[to] && !connect(b(), markLine(b(), next))) return props.status(label.blocked);
      setInk(next);
      if (b().lives[to]) return props.status(label.finish);
    }
    props.status(label.steer);
  }
  const keydown = (e: KeyboardEvent) => {
    if (!input(e)) return;
    if (e.key === "Escape" && props.pending) {
      e.preventDefault();
      props.redraw();
      return;
    }
    if (props.blocked || drag) return;
    const step = ["ArrowLeft", "ArrowUp"].includes(e.key) ? -1 : ["ArrowRight", "ArrowDown"].includes(e.key) ? 1 : 0;
    if (manual() && (direction(e) >= 0 || e.key === "Backspace")) {
      steer(direction(e));
    } else if (e.key.toLowerCase() === "f" && selected() !== undefined && !manual()) {
      setManual(true);
      setInk([selected()!]);
      props.status(label.steer);
    } else if (step) {
      if (props.draft) place(props.draft[0] + step);
      else setCursor((cursor() + step + b().dots.length) % b().dots.length);
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      if (e.repeat) return;
      if (manual()) {
        const path = markLine(b(), ink());
        if (connect(b(), path)) show(path);
        else props.status(label.unfinished);
      } else if (props.draft) props.play(props.draft);
      else choose(b().dots[cursor()], true);
    } else return;
    e.preventDefault();
  };
  const preview = () => props.draft ?? props.hint;
  const marker = () => preview()?.[preview()![0] + 1];
  const dots = createMemo(() => marker() === undefined ? b().dots : [...b().dots, marker()!]);
  const position = (p: number) => `translate(${xOf(p)} ${yOf(p)}) scale(${dotScale(dots(), p)})`;
  const moves = createMemo(() => b().moves.map((_, i) => i));
  return <svg ref={svg} class="paper-garden" viewBox="-4 -4 72 80" tabindex="0" role="application"
    aria-label={label.garden + " · " + label.lives(cursor() + 1, b().lives[b().dots[cursor()]])}
    onKeyDown={keydown} onPointerDown={down} onPointerMove={move} onPointerUp={up}
    onLostPointerCapture={() => { if (drag) reset(); }} onPointerCancel={() => { if (drag) reset(); }}>
    <For each={moves()}>{i => {
      const path = () => b().moves[i] ?? [];
      return <path class="garden-line" data-player={b().owners[i]} data-last={i === b().moves.length - 1 || undefined}
        pathLength="1" d={stroke(path().slice(1), path()[0], b())} />;
    }}</For>
    <path class="garden-line" data-player={b().turn} data-invalid={invalid() || undefined} d={stroke(ink())} />
    <Show when={preview()}>{line =>
      <path class="garden-line pending" data-player={b().turn} d={stroke(line().slice(1), line()[0], b())} />}
    </Show>
    <For each={b().dots}>{p => {
      const n = () => b().lives[p];
      return <g class="garden-dot" data-free={n()} data-selected={selected() === p || undefined}
        data-cursor={!manual() && p === b().dots[cursor()] || undefined} transform={position(p)}>
        <circle r="2.8" class="garden-focus" />
        <circle r={n() ? "1.05" : ".68"} class="garden-core" />
        <circle r="1.93" class="garden-ring" pathLength="12" stroke-dasharray={
          n() === 3 ? "3 1" : n() === 2 ? "3 1 3 5" : "3 9"} transform="rotate(-135)" />
      </g>;
    }}</For>
    <Show when={manual()}>
      <circle cx={xOf(ink().at(-1)!)} cy={yOf(ink().at(-1)!)} class="garden-new" r=".85" />
    </Show>
    <Show when={marker() !== undefined}>
      <circle class="garden-new" r="1.5" transform={position(marker()!)} />
    </Show>
  </svg>;
}
