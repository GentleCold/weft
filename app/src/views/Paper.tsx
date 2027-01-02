import { createEffect, createMemo, createSignal, For, onCleanup, onSettled, Show, untrack } from "solid-js";

import { createPaper, hintPaper, replayPaper, type Level, type Paper, type PaperSlot } from "../lib/paper";
import { goal } from "../lib/soccer";
import { xOf, yOf, type Sprouts } from "../lib/sprouts";
import type { createSheet } from "../state/boxes";
import { saveArtifact, savingFile } from "../state/download";
import type { createGameSync } from "../state/games";
import { asking, confirm, zoomed } from "../state/ui";
import { t } from "../strings";
import { TableInvite } from "./Boxes";
import { dotScale, Garden, Pitch, stroke } from "./PaperBoard";
import { Icon, IconButton, Segmented } from "./ui";
import "../styles/paper.css";

const label = t.paper, boxes = t.boxes, online = t.gameSync;
type Props = {
  slot: PaperSlot; sheet: ReturnType<typeof createSheet>; sync: ReturnType<typeof createGameSync>;
  live: boolean; away: boolean; setup: boolean; enter: () => void; back: () => void; configure: () => void;
  focus: () => void; pending: boolean; drawing: (cancel?: () => void) => void;
};

function artwork(board: Paper & Sprouts) {
  return saveArtifact("Weft-Sprouts.png", async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 1440;
    canvas.height = 1600;
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "#fbf9f6";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.scale(20, 20);
    ctx.translate(4, 4);
    ctx.lineCap = ctx.lineJoin = "round";
    ctx.lineWidth = .54;
    board.moves.forEach(([split, ...line], i) => {
      ctx.strokeStyle = board.owners[i] === 1 ? "#46568a" : "#b4512a";
      ctx.stroke(new Path2D(stroke(line, split)));
    });
    for (const point of board.dots) {
      ctx.beginPath();
      const radius = (board.lives[point] ? 1 : .65) * dotScale(board.dots, point);
      ctx.arc(xOf(point), yOf(point), radius, 0, Math.PI * 2);
      ctx.fillStyle = "#272735";
      ctx.fill();
    }
    return new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject()));
  });
}

function Setup(props: { game: Props }) {
  const g = props.game, slot = g.slot;
  const initial = untrack(g.sheet.game);
  const [level, setLevel] = createSignal(initial.level);
  const [count, setCount] = createSignal(initial.seeds);
  const [live, setLive] = createSignal(false);
  const [creating, setCreating] = createSignal(false);
  const table = () => g.sync.paperTable(slot);
  const disabled = () => live() && (g.sync.busy() || !g.sync.online(slot) || !!table());
  let active = true;
  onCleanup(() => { active = false; });
  function start() {
    if (disabled()) return;
    if (!live()) {
      g.sheet.change(createPaper(slot, count(), level()));
      return g.back();
    }
    setCreating(true);
    g.focus();
    void g.sync.act({ kind: "open_paper", slot, seeds: count() }, () => {
      if (active) g.enter();
    }).finally(() => { if (active) setCreating(false); });
  }
  return <div class="boxes-setup paper-setup" inert={creating()}>
    <Segmented label={boxes.mode} value={live() ? "live" : "solo"}
      options={[{ value: "solo", label: boxes.solo }, { value: "live", label: online.live }]}
      onChange={v => { setLive(v === "live"); if (v === "live") g.sync.refresh(); }} />
    <div class="paper-guide">
      <Icon name={slot} />
      <strong>{slot === "soccer" ? label.soccerName : label.sproutsName}</strong>
      <p>{slot === "soccer" ? label.soccerRules : label.sproutsRules}</p>
    </div>
    <Show when={slot === "sprouts"}>
      <div class="boxes-count">
        <IconButton icon="minus" label={boxes.less(label.seeds)} disabled={count() <= 2}
          onClick={() => setCount(n => n - 1)} />
        <span>{label.seeds}　{count()}</span>
        <IconButton icon="plus" label={boxes.more(label.seeds)} disabled={count() >= 8}
          onClick={() => setCount(n => n + 1)} />
      </div>
    </Show>
    <Show when={!live()} fallback={
      <p>{!table() ? online.invite : table()?.guest && !g.sync.seat(table()) ? online.full : online.occupied}</p>
    }>
      <Segmented label={boxes.level} value={level()} onChange={setLevel}
        options={(["easy", "normal", "expert"] as const).map(value => ({ value, label: boxes[value] }))} />
    </Show>
    <button type="button" class="loom-main" disabled={disabled()} onClick={start}>
      {live() ? online.create : !initial.winner && initial.moves.length ? boxes.restart : boxes.play}
    </button>
  </div>;
}

export function PaperGame(props: Props) {
  const { slot, sync, sheet } = props;
  const room = createMemo(() => sync.paperTable(slot), { equals: (a, b) => a?.revision === b?.revision });
  const seat = () => sync.seat(room() ?? null);
  const closed = () => props.live && !seat();
  const b = createMemo(() => {
    const live = props.live && room();
    return live ? replayPaper(slot, live.seeds, live.moves) : sheet.game();
  });
  const [status, say] = createSignal("");
  const [draft, setDraft] = createSignal<number[]>();
  const [tip, setTip] = createSignal<number[]>();
  const [thinking, think] = createSignal(false);
  const [hidden, hide] = createSignal(document.hidden);
  const connected = () => sync.online(slot);
  const cpu = () => !props.live && !b().winner && b().turn === 2;
  const blocked = () => !!b().winner || props.away || props.setup || (props.live
    ? !connected() || !room()?.guest || sync.busy() || b().turn !== seat()
    : cpu() || sheet.conflict());
  const name = (side: number) => props.live ? side === seat() ? online.you : online.other : boxes.soloPlayers[side - 1];
  const both = [1, 2] as const;
  let worker: Worker | undefined;
  function stopAnalysis() {
    think(false);
    worker?.terminate();
    worker = undefined;
  }
  const clear = () => {
    setTip(undefined);
    setDraft(undefined);
    say("");
    props.drawing();
    stopAnalysis();
  };
  createEffect(b, clear);
  createEffect(() => props.pending, pending => { if (pending) stopAnalysis(); });
  let mounted = true;
  onCleanup(() => { mounted = false; worker?.terminate(); });
  onSettled(() => {
    const visibility = () => hide(document.hidden);
    document.addEventListener("visibilitychange", visibility);
    return () => document.removeEventListener("visibilitychange", visibility);
  });

  function preview(path?: number[]) {
    setDraft(path);
    setTip(undefined);
    props.drawing(path ? redraw : undefined);
  }
  function play(path: number[]) {
    if (blocked()) return;
    const now = room();
    if (props.live) {
      if (now) void sync.act({ kind: "draw", revision: now.revision, path });
    } else sheet.move(b(), path);
  }
  function analyze(board: Paper, level: Level, reply: boolean) {
    worker?.terminate();
    say("");
    think(true);
    function receive(move?: number[]) {
      stopAnalysis();
      if (!move || b() !== board || props.live || props.away || props.setup) return;
      if (reply) {
        if (!hidden() && !asking() && !zoomed() && !sync.waitForBoard(slot) && !sheet.conflict()) {
          sheet.move(board, move);
        }
      } else if (!props.pending) setTip(move);
    }
    const fallback = () => receive(hintPaper(board, level));
    try {
      const job = worker = new Worker(new URL("../lib/paperWorker.ts", import.meta.url), { type: "module" });
      job.onmessage = e => { if (job === worker) receive(e.data); };
      job.onerror = () => { if (job === worker) fallback(); };
      job.postMessage({ board, level });
    } catch { fallback(); }
  }
  createEffect(() => cpu() && !props.away && !props.setup && !hidden() && !asking() && !zoomed() && !sheet.conflict() &&
    !sync.waitForBoard(slot) && b(), from => {
    if (!from) return;
    const timer = window.setTimeout(() => analyze(from, from.level, true),
      from.slot === "soccer" && from.chain ? 270 : 510);
    return () => clearTimeout(timer);
  });
  async function leave() {
    const now = room();
    if (!now || now.guest && !b().winner && !await confirm(online.closing, online.leave)) return;
    if (!mounted || props.away || now !== room()) return;
    props.focus();
    void sync.act({ kind: "leave", revision: now.revision }, () => { if (mounted && !props.away) props.back(); });
  }
  function title() {
    const board = b();
    if (board.winner) return boxes.winner(name(board.winner));
    if (props.live) {
      if (!connected()) return online.connecting;
      if (!room()?.guest) return online.waiting;
      if (sync.busy()) return online.playing;
      if (blocked()) return online.waitingMove;
    }
    if (cpu()) return boxes.wait;
    return boxes.turn(name(board.turn));
  }
  function detail() {
    const board = b();
    if (props.live && !room()?.guest) return online.invite;
    if (board.winner) {
      if (board.slot === "sprouts") return label.sealed;
      if (!goal(board.ball)) return label.stuck;
      return board.winner === board.owners.at(-1) ? label.goal : label.own;
    }
    if (draft()) return label.preview;
    if (status()) return status();
    if (tip()) return board.slot === "soccer" ? label.aim : label.tip;
    if (thinking() && !cpu()) return label.thinking;
    if (board.slot === "sprouts") return blocked() ? label.steps(board.moves.length + 1) : label.draw;
    return board.chain ? label.bounce(board.chain) : (props.live && seat() === 2 ? label.down : label.up) +
      (blocked() ? "" : " · " + label.shot);
  }
  const garden = () => { const v = b(); return v.slot === "sprouts" && v; };
  const pitch = () => { const v = b(); return v.slot === "soccer" && v; };
  const focusBoard = () => field.querySelector("svg")?.focus({ preventScroll: true });
  const submitting = () => props.live && !!connected() && sync.busy();
  function redraw() {
    if (submitting()) return;
    preview();
    say("");
    focusBoard();
  }
  let field!: HTMLDivElement;
  return <>
    <Show when={!props.live}>
      <TableInvite slot={slot} sync={sync} away={props.away || props.setup} focus={props.focus} enter={props.enter} />
    </Show>
    <Show when={props.setup}><Setup game={props} /></Show>
    <Show when={!props.away && !props.setup && (closed() || !props.live && sheet.conflict())}>
      <div class="boxes-setup">
        <p role="alert">{closed() ? online.closed : boxes.conflict}</p>
        <button class="loom-main" type="button" onClick={() => {
          if (closed()) props.back();
          else { sheet.reload(); props.focus(); }
        }}>{closed() ? boxes.back : boxes.reload}</button>
      </div>
    </Show>
    <Show when={!closed() && (props.live || !sheet.conflict())}>
      <div class="boxes-play paper-play" hidden={props.away || props.setup}>
        <div class="boxes-top">
          <div class="boxes-score">
            <For each={both}>{side =>
              <div data-player={side} class={{ current: (b().winner ?? b().turn) === side }}>
                <Icon name={side === 1 ? "warp" : "weft"} />{name(side)}
              </div>}
            </For>
          </div>
        </div>
        <div class="boxes-field paper-field" ref={field}>
          <Show when={pitch()}>{v =>
            <Pitch board={v()} blocked={blocked()} play={play} hint={tip()} />}
          </Show>
          <Show when={garden()}>{v =>
            <Garden board={v()} blocked={blocked()} play={play} hint={tip()} status={text => {
              say(text);
              setTip(undefined);
            }} draft={draft()} preview={preview} pending={props.pending}
              drawing={busy => props.drawing(busy ? redraw : undefined)} />}
          </Show>
        </div>
        <div class="boxes-status" role="status" aria-atomic="true">
          <strong>{title()}</strong><small>{detail()}</small>
        </div>
        <footer class="boxes-actions">
          <Show when={props.pending} fallback={<>
            <Show when={!props.live} fallback={
              <button type="button" disabled={!connected() || sync.busy()} onClick={leave}>
                {room()?.guest ? online.leave : online.cancel}
              </button>
            }>
              <button type="button" disabled={!b().owners.includes(1)} onClick={() => { focusBoard(); sheet.undo(); }}>
                <Icon name="undo" />{boxes.undo}
              </button>
              <Show when={!b().winner} fallback={
                <button type="button" class="loom-main" onClick={() => {
                  focusBoard();
                  sheet.change(createPaper(slot, b().seeds, b().level, b().first === 1 ? 2 : 1));
                }}>{boxes.swap}</button>
              }>
                <button type="button" disabled={cpu() || thinking()} aria-pressed={tip() ? "true" : "false"}
                  onClick={() => { focusBoard(); if (tip()) setTip(undefined); else analyze(b(), "expert", false); }}>
                  <Icon name="hint" />{boxes.hint}
                </button>
              </Show>
              <button type="button" onClick={props.configure}><Icon name="plus" />{boxes.setup}</button>
            </Show>
            <Show when={b().winner && garden()}>{v =>
              <IconButton icon="download" label={t.weaving.save} disabled={savingFile()}
                onClick={() => artwork(v())} />}
            </Show>
          </>}>
            <button type="button" disabled={submitting()} onClick={redraw}><Icon name="undo" />{label.redraw}</button>
            <Show when={draft()}>{line =>
              <button type="button" disabled={blocked()} class="loom-main" onClick={() => {
                focusBoard();
                play(line());
              }}>{label.commit}</button>
            }</Show>
          </Show>
        </footer>
      </div>
    </Show>
  </>;
}
