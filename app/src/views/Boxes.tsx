import { createEffect, createMemo, createSignal, For, onSettled, Show, untrack } from "solid-js";

import { opponents, sizes, suggest, type Board, type Edge, type Player, type Rules } from "../lib/boxes";
import type { createBoxes } from "../state/boxes";
import { asking, zoomed } from "../state/ui";
import { t } from "../strings";
import { Icon, Segmented } from "./ui";
import "../styles/boxes.css";

const label = t.boxes;
const players = (local: boolean) => local ? label.players : label.soloPlayers;
const pair = [1, 2] as const;

function Setup(props: { initial: Rules; replacing: boolean; start: (rules: Rules, keyboard: boolean) => void }) {
  const initial = untrack(() => props.initial);
  const [local, setLocal] = createSignal(initial.opponent === "local");
  const [level, setLevel] = createSignal(initial.opponent === "local" ? "normal" : initial.opponent);
  const [size, setSize] = createSignal(initial.size);
  const [first, setFirst] = createSignal(initial.first);
  const start = (event: MouseEvent) =>
    props.start({ size: size(), first: first(), opponent: local() ? "local" : level() }, !event.detail);
  return <div class="boxes-setup">
    <p>{label.rule}</p>
    <div><span>{label.mode}</span>
      <Segmented label={label.mode} value={local() ? "local" : "solo"}
        options={["solo", "local"].map(value => ({ value, label: value === "local" ? label.local : label.solo }))}
        onChange={v => setLocal(v === "local")} />
    </div>
    <Show when={!local()}>
      <div><span>{label.level}</span>
        <Segmented label={label.level} value={level()} onChange={setLevel}
          options={opponents.filter(v => v !== "local").map(value => ({ value, label: label[value] }))} />
      </div>
    </Show>
    <div><span>{label.size}</span>
      <Segmented label={label.size} value={String(size())} onChange={v => setSize(Number(v) as Rules["size"])}
        options={sizes.map(n => ({ value: String(n), label: n + "×" + n }))} />
    </div>
    <div><span>{label.first}</span>
      <Segmented label={label.first} value={String(first())} onChange={v => setFirst(Number(v) as Player)}
        options={pair.map(p => ({ value: String(p), label: players(local())[p - 1] }))} />
    </div>
    <button type="button" class="loom-main" onClick={start}>{props.replacing ? label.restart : label.play}</button>
  </div>;
}

export function Boxes(props: {
  match: ReturnType<typeof createBoxes>; setup: boolean; configure: (v: boolean) => void;
}) {
  const match = props.match, b = match.game;
  let playArea!: HTMLDivElement;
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
  createEffect(() => cpu() && !props.setup && !hidden() && !asking() && !zoomed() && b(), from => {
    if (!from) return;
    const timer = window.setTimeout(() => {
      const reply = suggest(from);
      if (reply) match.move(from, reply.id);
    }, 490);
    return () => clearTimeout(timer);
  });

  // Undo and rematch can disable or remove the button that owns focus.
  let returnToGrid = false;
  createEffect(b, () => {
    if (!returnToGrid) return;
    returnToGrid = false;
    playArea.querySelector<HTMLButtonElement>('.boxes-edge[tabindex="0"]')?.focus();
  });
  function start(next: Rules, keyboard: boolean) {
    returnToGrid = keyboard;
    setTip(undefined);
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
    if (done()) return label.final(scores()[0], scores()[1]);
    if (b().gain) return label.point(b().gain) + " · " + label.again;
    return label.left(left());
  }
  return <Show when={props.setup} fallback={
    <div class="boxes-play" ref={playArea}>
      <div class="boxes-score">
        <For each={pair}>{p =>
          <div data-player={p} class={{ current: !done() && b().turn === p }}>
            <i class="boxes-mark" />{name(p)}<strong>{scores()[p - 1]}</strong>
          </div>
        }</For>
      </div>
      <Grid board={b()} blocked={cpu() || done()} hint={tip()?.id} name={name}
        move={id => { setTip(undefined); match.move(b(), id); }} />
      <div class="boxes-status" role="status" aria-atomic="true">
        <strong>{status()}</strong>
        <small>{advice()}</small>
      </div>
      <footer class="boxes-actions">
        <button type="button" disabled={!canUndo()} onClick={event => {
          setTip(undefined);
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
        <button type="button" onClick={() => props.configure(true)}><Icon name="refresh" />{label.setup}</button>
      </footer>
    </div>
  }>
    <Setup initial={rules()} replacing={!done() && canUndo()} start={start} />
  </Show>;
}

function Grid(props: {
  board: Board; blocked: boolean; hint?: number; name: (p: number) => string; move: (id: number) => void;
}) {
  const b = () => props.board;
  const n = () => b().rules.size;
  const indices = (count: number) => Array.from({ length: count }, (_, i) => i);
  const dots = createMemo(() => indices((n() + 1) ** 2));
  const cells = createMemo(() => indices(n() ** 2));
  const position = (x: number, y: number) => ({ left: x * 100 / n() + "%", top: y * 100 / n() + "%" });
  const [cursor, setCursor] = createSignal(0);
  createEffect(() => props.hint, hint => { if (hint !== undefined) setCursor(hint); });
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
      case "End": col = n(); break;
      default: return;
    }
    event.preventDefault();
    if (next < 0 || next > 2 * n()) return;
    const start = Math.floor(next / 2) * (2 * n() + 1) + (next % 2) * n();
    const id = start + Math.max(0, Math.min(col, n() - 1 + next % 2));
    const grid = (event.currentTarget as HTMLElement).parentElement!;
    grid.querySelectorAll("button")[id].focus();
  };
  return <div class="boxes-grid" role="group" aria-label={label.board} style={{ "--cell": (100 / n()) + "%" }}>
    <For each={cells()}>{i => <div class="boxes-cell" style={position(i % n(), Math.floor(i / n()))}
      data-player={b().owners[i]} aria-hidden="true">
      <Show when={b().owners[i]}><i class="boxes-mark" /></Show>
    </div>}</For>
    <For each={b().edges}>{edge => {
      const owner = () => b().lines[edge.id];
      const disabled = () => props.blocked || !!owner();
      const title = label.edge(edge.x + 1, edge.y + 1, edge.vertical);
      return <button type="button" class="boxes-edge" style={position(edge.x, edge.y)} data-player={owner()}
        data-vertical={String(edge.vertical)} data-last={String(edge.id === b().moves.at(-1))}
        data-hint={String(props.hint === edge.id)}
        tabindex={cursor() === edge.id ? 0 : -1} aria-disabled={disabled() ? "true" : "false"}
        aria-label={title + (owner() ? " · " + props.name(owner()) : props.hint === edge.id ? " · " + label.hint : "")}
        onFocus={() => setCursor(edge.id)} onKeyDown={e => focus(e, edge)}
        onClick={() => { if (!disabled()) props.move(edge.id); }} />;
    }}</For>
    <For each={dots()}>{i => <i class="boxes-dot" style={position(i % (n() + 1), Math.floor(i / (n() + 1)))} />}</For>
  </div>;
}
