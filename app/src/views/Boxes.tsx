import { createEffect, createMemo, createSignal, For, onCleanup, onSettled, Show, untrack } from "solid-js";

import {
  board, limit, opponents, play, suggest, validCount, type Board, type Edge, type Rules,
} from "../lib/boxes";
import type { PaperSlot } from "../lib/paper";
import type { createBoxes } from "../state/boxes";
import type { createGameSync } from "../state/games";
import { asking, confirm, zoomed } from "../state/ui";
import { t } from "../strings";
import { Icon, IconButton, Segmented } from "./ui";
import "../styles/boxes.css";

const label = t.boxes, online = t.gameSync;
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

function Setup(props: {
  initial: Board; replacing: boolean; sync: ReturnType<typeof createGameSync>;
  start: (rules: Rules, keyboard: boolean) => void; enter: () => void; focus: () => void;
}) {
  const { cols, rows, rules } = untrack(() => props.initial);
  const [level, setLevel] = createSignal(rules.opponent === "local" ? "normal" : rules.opponent);
  const [width, setWidth] = createSignal(String(cols));
  const [height, setHeight] = createSignal(String(rows));
  const [live, setLive] = createSignal(false);
  const [creating, setCreating] = createSignal(false);
  let active = true;
  onCleanup(() => { active = false; });
  const sync = props.sync;
  const x = () => Number(width()), y = () => Number(height());
  const valid = () => validCount(x()) && validCount(y());
  let submit!: HTMLButtonElement;
  const unavailable = () => !valid() || live() && (sync.busy() || !sync.online() || !!sync.table());
  createEffect(unavailable, disabled => {
    if (disabled && document.activeElement === submit) props.focus();
    submit.disabled = disabled;
  });
  function start(event: MouseEvent) {
    if (unavailable()) return;
    if (live()) {
      props.focus();
      setCreating(true);
      void sync.act({ kind: "create", cols: x(), rows: y(), first: 1 }, () => {
        if (active) props.enter();
      }).finally(() => { if (active) setCreating(false); });
    } else props.start({ size: x() === y() ? x() : [x(), y()], first: 1, opponent: level() }, !event.detail);
  }
  return <div class="boxes-setup" inert={creating()}>
    <Segmented label={label.mode} value={live() ? "live" : "solo"}
      options={[{ value: "solo", label: label.solo }, { value: "live", label: online.live }]}
      onChange={v => { setLive(v === "live"); if (v === "live") sync.refresh(); }} />
    <div class="boxes-preview">
      <Show when={valid()}><div class="boxes-sample" aria-hidden="true" style={{ "--x": x(), "--y": y() }} /></Show>
    </div>
    <div class="boxes-counts">
      <Count label={label.cols} value={width()} change={setWidth} />
      <Count label={label.rows} value={height()} change={setHeight} />
    </div>
    <Show when={!live()} fallback={
      <p>{!sync.table() ? online.invite : sync.table()?.guest && !sync.seat() ? online.full : online.occupied}</p>
    }>
      <Segmented label={label.level} value={level()} onChange={setLevel}
        options={opponents.filter(v => v !== "local").map(value => ({ value, label: label[value] }))} />
    </Show>
    <button type="button" class="loom-main" onClick={start} ref={submit}>
      {!valid() ? label.range(limit) : live() ? online.create : props.replacing ? label.restart : label.play}
    </button>
  </div>;
}

export function TableInvite(props: {
  slot?: PaperSlot; sync: ReturnType<typeof createGameSync>; away: boolean; focus: () => void; enter: () => void;
}) {
  const sync = props.sync;
  const table = () => props.slot ? sync.paperTable(props.slot) : sync.table();
  const seat = () => sync.seat(table() ?? null);
  // A seated player can revisit a cached line and discard it while offline.
  const offlineBoard = () => props.slot === "sprouts" && !!seat() && !sync.online(props.slot);
  let invitation!: HTMLButtonElement;
  let enterOnReply = false;
  createEffect(() => [props.away || !table() || !!table()?.guest && !seat(),
    !offlineBoard() && (!sync.online(props.slot) || sync.busy())],
    ([hidden, disabled]) => {
      if (hidden) enterOnReply = false;
      // A remote cancellation or another player's join can remove the focused action.
      if ((hidden || disabled) && document.activeElement === invitation) props.focus();
      invitation.hidden = hidden;
      invitation.disabled = disabled;
    });
  onCleanup(() => { enterOnReply = false; });
  function join() {
    const current = table();
    if (!current) return;
    props.focus();
    if (offlineBoard()) return props.enter();
    enterOnReply = true;
    const action = seat() ? { kind: "list" } as const : { kind: "join", revision: current.revision } as const;
    void sync.act(action, next => {
      const room = props.slot ? next.paper?.find(r => r.slot === props.slot) : next.table;
      if (enterOnReply && !props.away && room && sync.seat(room)) props.enter();
    });
  }
  return <button type="button" class="boxes-invite" hidden ref={invitation} onClick={join}>
    <Icon name="network" />{seat() ? online.enter : online.join}
    <Show when={!props.slot}><small aria-hidden="true">{sync.table()?.cols} × {sync.table()?.rows}</small></Show>
  </button>;
}

export function Boxes(props: {
  match: ReturnType<typeof createBoxes>; setup: boolean; configure: (v: boolean) => void;
  sync: ReturnType<typeof createGameSync>; live?: boolean; away?: boolean; enter: () => void; focus: () => void;
}) {
  const match = props.match, sync = props.sync, live = props.live ? sync : undefined;
  const table = () => live?.table();
  const cols = createMemo(() => table()?.cols ?? 1), rows = createMemo(() => table()?.rows ?? 1);
  const first = createMemo(() => table()?.first === 2 ? 2 : 1);
  const empty = createMemo(() => live && board({
    size: [cols(), rows()], first: first(), opponent: "local",
  }));
  const b = createMemo(() => live ? (table()?.moves ?? []).reduce(play, empty()!) : match.game());
  const blocked = () => live && (!live.online() || !table()?.guest || live.busy() || live.seat() !== b().turn);
  const leave = async () => {
    const last = table();
    if (!live || !last || last.guest && !done() && !await confirm(online.closing, online.leave)) return;
    props.focus();
    void live.act({ kind: "leave", revision: last.revision }, () => props.configure(false));
  };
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
      // Moves reuse the same grid, including an opponent's move while the table is hidden.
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
  const name = (p: number) => live ? live.seat() === p ? online.you : online.other : players(local())[p - 1];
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
    if (live) {
      if (!live.online()) return online.connecting;
      if (!table()?.guest) return online.waiting;
      if (live.busy()) return online.playing;
      if (blocked()) return online.waitingMove;
    }
    if (cpu()) return label.wait;
    return label.turn(name(b().turn));
  }
  function advice() {
    if (live && !table()?.guest) return online.invite;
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
      <Grid board={b()} blocked={cpu() || done() || !!blocked()} hint={tip()?.id} name={name}
        move={id => {
          if (live) {
            const now = table();
            if (now && !blocked()) void live.act({ kind: "move", revision: now.revision, edge: id });
          } else {
            match.move(b(), id);
          }
        }} />
      <div class="boxes-status" role="status" aria-atomic="true">
        <strong>{status()}</strong>
        <Show when={done()}><span class="boxes-final">{label.final(scores()[0], scores()[1])}</span></Show>
        <Show when={advice()}>{text => <small>{text()}</small>}</Show>
      </div>
      <Show when={!live} fallback={
        <footer class="boxes-actions">
          <button type="button" disabled={!live?.online() || live.busy()} onClick={leave}>
            {table()?.guest ? online.leave : online.cancel}
          </button>
        </footer>
      }>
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
      </Show>
    </div>
    <Show when={props.setup}>
      <Setup initial={b()} replacing={!done() && canUndo()} start={start} sync={sync}
        enter={props.enter} focus={props.focus} />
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
