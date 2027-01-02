import type { JSX } from "@solidjs/web";
import { createEffect, createMemo, createSignal, For, onSettled, Show, untrack } from "solid-js";

import {
  limit, opponents, suggest, validCount, type Board, type Edge, type Rules,
} from "../lib/boxes";
import type { createBoxes } from "../state/boxes";
import type { createGameSync } from "../state/games";
import { asking, zoomed } from "../state/ui";
import { t } from "../strings";
import { Icon, IconButton, Segmented } from "./ui";
import "../styles/boxes.css";

const label = t.boxes;
const players = (local: boolean) => local ? label.players : label.soloPlayers;
const pair = [1, 2] as const;

function Count(props: { label: string; value: string; change: (value: string) => void }) {
  const count = () => Number(props.value);
  const adjust = (step: number) => props.change(String(Math.max(1, Math.min(limit, Math.round(count()) + step))));
  return <div class="boxes-count">
    <IconButton icon="minus" label={label.less(props.label)} disabled={count() <= 1} onClick={() => adjust(-1)} />
    <label>{props.label}
      <input aria-label={props.label} type="number" min={1} max={limit} inputmode="numeric" required
        value={props.value} onInput={e => props.change(e.currentTarget.value)}
        onFocus={e => e.currentTarget.select()} />
    </label>
    <IconButton icon="plus" label={label.more(props.label)} disabled={count() >= limit} onClick={() => adjust(1)} />
  </div>;
}

export function Opponent(props: {
  value: Rules["opponent"]; change: (value: Rules["opponent"]) => void; children: JSX.Element;
}) {
  const local = () => props.value === "local";
  const [level, setLevel] = createSignal(untrack(() => props.value === "local" ? "normal" : props.value));
  return <>
    <Segmented label={label.mode} value={local() ? "local" : "solo"}
      options={[{ value: "solo", label: label.solo }, { value: "local", label: label.local }]}
      onChange={v => props.change(v === "local" ? "local" : level())} />
    {props.children}
    <Show when={!local()} fallback={<p>{label.together}</p>}>
      <Segmented label={label.level} value={level()} onChange={v => { setLevel(v); props.change(v); }}
        options={opponents.filter(v => v !== "local").map(value => ({ value, label: label[value] }))} />
    </Show>
  </>;
}

function Setup(props: {
  initial: Board; replacing: boolean; start: (rules: Rules, keyboard: boolean) => void; focus: () => void;
}) {
  const { cols, rows, rules } = untrack(() => props.initial);
  const [opponent, setOpponent] = createSignal(rules.opponent);
  const [width, setWidth] = createSignal(String(cols));
  const [height, setHeight] = createSignal(String(rows));
  const x = () => Number(width()), y = () => Number(height());
  const valid = () => validCount(x()) && validCount(y());
  let submit!: HTMLButtonElement;
  createEffect(() => !valid(), disabled => {
    if (disabled && document.activeElement === submit) props.focus();
    submit.disabled = disabled;
  });
  function start(event: MouseEvent) {
    if (valid()) props.start({ size: x() === y() ? x() : [x(), y()], first: 1, opponent: opponent() }, !event.detail);
  }
  return <div class="boxes-setup">
    <Opponent value={opponent()} change={setOpponent}>
      <div class="boxes-preview">
        <Show when={valid()}><div class="boxes-sample" aria-hidden="true" style={{ "--x": x(), "--y": y() }} /></Show>
      </div>
      <div class="boxes-counts">
        <Count label={label.cols} value={width()} change={setWidth} />
        <Count label={label.rows} value={height()} change={setHeight} />
      </div>
    </Opponent>
    <button type="button" class="loom-main" onClick={start} ref={submit}>
      {!valid() ? label.range(limit) : props.replacing ? label.restart : label.play}
    </button>
  </div>;
}

export function Boxes(props: {
  match: ReturnType<typeof createBoxes>; setup: boolean; configure: (v: boolean) => void;
  sync: ReturnType<typeof createGameSync>; away: boolean; focus: () => void;
}) {
  const match = props.match, sync = props.sync, b = match.game;
  let playArea!: HTMLDivElement;
  // WebKit resets scroll offsets when a board leaves the layout.
  createEffect(() => props.away || props.setup, away => {
    if (!away) return;
    const area = playArea, field = area.querySelector<HTMLElement>(".boxes-field")!;
    const { scrollTop, scrollLeft } = field, top = area.scrollTop;
    const { cols, rows } = untrack(b);
    area.hidden = true;
    return () => {
      area.hidden = false;
      // Moves reuse the same grid, including changes synchronized while hidden.
      const next = untrack(b);
      if (cols === next.cols && rows === next.rows) {
        area.scrollTop = top;
        field.scrollTo(scrollLeft, scrollTop);
      } else {
        area.scrollTop = 0;
        field.scrollTo(0, 0);
      }
    };
  });
  const rules = () => b().rules;
  const local = () => rules().opponent === "local";
  const name = (p: number) => players(local())[p - 1];
  const scores = createMemo(() => pair.map(p => b().owners.filter(owner => owner === p).length));
  const left = () => b().owners.length - scores()[0] - scores()[1];
  const done = () => !left();
  const cpu = () => !local() && b().turn === 2 && !done();
  const canUndo = () => local() ? b().moves.length > 0 : b().lines.includes(1);
  const [tip, setTip] = createSignal<ReturnType<typeof suggest>>();
  const [hidden, setHidden] = createSignal(document.hidden);
  onSettled(() => {
    const visibility = () => setHidden(document.hidden);
    document.addEventListener("visibilitychange", visibility);
    return () => document.removeEventListener("visibilitychange", visibility);
  });
  createEffect(() => cpu() && !props.setup && !props.away && !hidden() && !asking() && !zoomed() &&
    !sync.waitForBoard() && b(), from => {
    if (!from) return;
    const timer = window.setTimeout(() => {
      const reply = suggest(from);
      if (reply) match.move(from, reply.id);
    }, from.gain ? 310 : 490);
    return () => clearTimeout(timer);
  });

  // Undo and rematch can disable or remove the button that owns focus.
  let returnToGrid = false;
  createEffect(b, () => {
    setTip(undefined);
    if (!returnToGrid) return;
    returnToGrid = false;
    playArea.querySelector<HTMLButtonElement>('.boxes-edge[tabindex="0"]')?.focus();
  });
  function start(next: Rules, keyboard: boolean) {
    returnToGrid = keyboard;
    match.start(next);
    props.configure(false);
  }
  function status() {
    const [a, other] = scores();
    if (done()) return a === other ? label.draw : label.winner(name(a > other ? 1 : 2));
    if (cpu()) return label.wait;
    return label.turn(name(b().turn));
  }
  function advice() {
    const hint = tip();
    if (hint) return label[hint.reason];
    if (!b().moves.length) return label.intro;
    if (done()) return;
    if (b().gain) return label.point(b().gain) + " · " + label.again;
    return label.left(left());
  }
  return <>
    <div class="boxes-play" ref={playArea}>
      <div class="boxes-top">
        <div class="boxes-score">
          <For each={pair}>{p =>
            <div data-player={p} class={{ current: !done() && b().turn === p }}>
              <Icon name={p === 1 ? "warp" : "weft"} />{name(p)}<strong>{scores()[p - 1]}</strong>
            </div>
          }</For>
        </div>
      </div>
      <Grid board={b()} blocked={cpu() || done()} hint={tip()?.id} name={name} move={id => match.move(b(), id)} />
      <div class="boxes-status" role="status" aria-atomic="true">
        <strong>{status()}</strong>
        <Show when={done()}><span class="boxes-final">{label.final(scores()[0], scores()[1])}</span></Show>
        <Show when={advice()}>{text => <small>{text()}</small>}</Show>
      </div>
      <footer class="boxes-actions">
        <button type="button" disabled={!canUndo()} onClick={event => {
          returnToGrid = !event.detail;
          match.undo();
        }}>
          <Icon name="undo" />{label.undo}
        </button>
        <Show when={done()} fallback={
          <button type="button" disabled={cpu()} aria-pressed={tip() ? "true" : "false"}
            onClick={() => setTip(tip() ? undefined : suggest(b(), "expert"))}>
            <Icon name="hint" />{label.hint}
          </button>
        }>
          <button type="button" class="loom-main"
            onClick={e => start({ ...rules(), first: rules().first === 1 ? 2 : 1 }, !e.detail)}>
            {label.swap}
          </button>
        </Show>
        <button type="button" onClick={() => props.configure(true)}><Icon name="plus" />{label.setup}</button>
      </footer>
    </div>
    <Show when={props.setup}>
      <Setup initial={b()} replacing={!done() && canUndo()} start={start} focus={props.focus} />
    </Show>
  </>;
}

function Grid(props: {
  board: Board; blocked: boolean; hint?: number; name: (p: number) => string; move: (id: number) => void;
}) {
  const b = () => props.board;
  const cols = createMemo(() => b().cols), rows = createMemo(() => b().rows);
  const indices = (count: number) => Array.from({ length: count }, (_, i) => i);
  // Edge coordinates depend only on dimensions. Reuse the focused buttons
  // when an incoming checkpoint reconstructs the same board.
  const edges = createMemo(() => { cols(); rows(); return untrack(b).edges; });
  const dots = createMemo(() => indices((cols() + 1) * (rows() + 1)));
  const cells = createMemo(() => indices(cols() * rows()));
  const position = (x: number, y: number) => ({ left: x * 100 / cols() + "%", top: y * 100 / rows() + "%" });
  // A resized board needs a valid tab stop in the same render that moves focus.
  const [cursor, setCursor] = createSignal<number>(() => { cols(); rows(); return 0; });
  let grid!: HTMLDivElement;
  createEffect(() => props.hint, hint => {
    if (hint === undefined) return;
    setCursor(hint);
    grid.querySelectorAll("button")[hint].scrollIntoView({ block: "nearest", inline: "nearest" });
  });
  createEffect(() => b().moves.at(-1), last => {
    if (last === undefined || grid.querySelector(".boxes-edge:focus-visible")) return;
    grid.querySelectorAll("button")[last].scrollIntoView({ block: "nearest", inline: "nearest" });
  });
  const focus = (event: KeyboardEvent, edge: Edge) => {
    if (event.metaKey || event.ctrlKey || event.altKey || event.isComposing || event.defaultPrevented) return;
    const { x, y, vertical } = edge;
    const row = 2 * y + +vertical;
    let next = row, col = x;
    switch (event.key) {
      case "ArrowUp": next--; break;
      case "ArrowDown": next++; break;
      case "ArrowLeft": col--; break;
      case "ArrowRight": col++; break;
      case "Home": col = 0; break;
      case "End": col = cols(); break;
      default: return;
    }
    event.preventDefault();
    if (next < 0 || next > 2 * rows()) return;
    const start = Math.floor(next / 2) * (2 * cols() + 1) + (next % 2) * cols();
    const id = start + Math.max(0, Math.min(col, cols() - 1 + next % 2));
    grid.querySelectorAll("button")[id].focus();
  };
  return <div class="boxes-field">
    <div class="boxes-grid" ref={grid} role="group" aria-label={label.board}
      style={{ "--cols": cols(), "--rows": rows() }}>
      <For each={cells()}>{i => <div class="boxes-cell" style={position(i % cols(), Math.floor(i / cols()))}
        data-player={b().owners[i]} aria-hidden="true">
        <Show when={b().owners[i]}><Icon name={b().owners[i] === 1 ? "warp" : "weft"} /></Show>
      </div>}</For>
      <For each={edges()}>{edge => {
        const owner = () => b().lines[edge.id];
        const disabled = () => props.blocked || !!owner();
        const title = label.edge(edge.x + 1, edge.y + 1, edge.vertical);
        return <button type="button" class="boxes-edge" style={position(edge.x, edge.y)} data-player={owner()}
          data-vertical={String(edge.vertical)} data-last={String(edge.id === b().moves.at(-1))}
          data-hint={String(props.hint === edge.id)}
          tabindex={cursor() === edge.id ? 0 : -1} aria-disabled={disabled() ? "true" : "false"}
          aria-label={title + (owner() ? " · " + props.name(owner()) :
            props.hint === edge.id ? " · " + label.hint : "")}
          onFocus={() => setCursor(edge.id)} onKeyDown={e => focus(e, edge)}
          onClick={() => { if (!disabled()) props.move(edge.id); }} />;
      }}</For>
      <For each={dots()}>{i =>
        <i class="boxes-dot" style={position(i % (cols() + 1), Math.floor(i / (cols() + 1)))} />
      }</For>
    </div>
  </div>;
}
