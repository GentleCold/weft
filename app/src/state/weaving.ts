// Keep a separate in-progress piece for each game. The clock only changes
// the progress bar between picks. Pause commits its remaining fraction.
import { createMemo, createSignal } from "solid-js";

import {
  beat, GOLD, hint, KEEP, optimal, patterns, readStudio, rowLimit, startWork, swap, target, weave,
  type Game, type Page, type Studio, type Work,
} from "../lib/weaving";
import { t } from "../strings";
import { currentProfile, leavePending, profileKey } from "./pairing";
import { confirm } from "./ui";

interface Controls {
  focus: () => void;
  ready: () => void;
  pluck: (high: boolean) => void;
  still: () => boolean;
  leaveAlbum: () => void;
}

export function createStudio(controls: Controls) {
  const key = profileKey("weft.weaving");
  let data: Studio;
  let damaged = false;
  try { data = readStudio(localStorage.getItem(key)); }
  catch { damaged = true; data = readStudio(null); }
  const [saved, publish] = createSignal(data);
  const [failed, setFailed] = createSignal(damaged);
  const [picking, pick] = createSignal(false);
  const [detail, inspect] = createSignal<Work>();
  const [playing, play] = createSignal(false);
  const [replay, animate] = createSignal(false);
  const [tip, showTip] = createSignal(false);
  const [trail, remember] = createSignal<number[]>([]);
  const page = () => saved().page;
  const game = (): Game => {
    const active = page();
    return active === "shuttle" ? "cross" : active;
  };
  const draft = () => saved().drafts[game()];
  const work = createMemo(() => draft() ?? startWork(game(), game() === "free" ? 9 : game() === "puzzle" ? 2 : 0));
  const puzzle = () => game() === "puzzle";
  const free = () => game() === "free";
  const moves = () => optimal(work().pattern) + 4 - work().moves;
  const match = () => work().lift === target(work().pattern, work().rows.length).lift;
  const stuck = () => puzzle() && !moves() && !match();
  const goal = () => tip() ? hint(work()) : undefined;
  const timed = () => game() === "cross" && !work().manual && !controls.still();
  let bar: HTMLElement | undefined;
  let frame = 0, last = 0, duration = 0, left = 0;
  let running = false;
  let alive = true;

  function store(change: Partial<Studio>) {
    data = { ...data, ...change };
    publish(data);
    if (damaged || leavePending() || !currentProfile()) return;
    try { localStorage.setItem(key, JSON.stringify(data)); setFailed(false); }
    catch { setFailed(true); }
  }
  const update = (w: Work) => store({ drafts: { ...data.drafts, [w.game]: w } });
  function pause() {
    animate(false);
    const current = data.drafts.cross;
    if (running && duration && current && data.page === "cross") {
      update({ ...current, remaining: Math.max(0, left / duration) });
    }
    cancelAnimationFrame(frame);
    running = false;
    play(false);
  }
  function resetRow() {
    showTip(false);
    remember([]);
    left = duration = 0;
  }
  function navigate(next: Page) {
    if (next === data.page || running) return;
    pause();
    resetRow();
    store({ page: next });
  }
  function closeDetail() {
    animate(false);
    inspect(undefined);
    controls.focus();
  }
  function view(w: Work) {
    pause();
    inspect(w);
    controls.focus();
  }
  function finish(w: Work) {
    if (!w.rows.length) return;
    resetRow();
    store({ drafts: { ...data.drafts, [w.game]: undefined }, pieces: [w, ...data.pieces].slice(0, KEEP) });
    view(w);
  }
  function clock(next: Work) {
    duration = beat(next);
    left = duration * (next.remaining ?? 1);
    last = performance.now();
    if (bar) bar.style.transform = "scaleX(" + left / duration + ")";
  }
  function commit(repeat = false) {
    if (!running || puzzle() && !match()) return;
    if (puzzle() || free()) controls.focus();
    let w = work();
    const count = repeat && free() ? patterns[w.pattern].lifts.length : 1;
    for (let i = 0; i < count; i++) w = weave(w, duration ? left / duration : 0);
    controls.pluck(w.rows.at(-1)?.yarn === GOLD || w.rows.length === rowLimit(w.game));
    resetRow();
    if (w.rows.length === rowLimit(w.game)) return finish(w);
    update(w);
    if (timed()) clock(w);
  }
  function tick(now: number) {
    if (!running) return;
    if (now - last > 500) return pause();
    left -= Math.max(0, now - last);
    last = now;
    if (left <= 0) commit();
    if (!running) return;
    if (bar) bar.style.transform = "scaleX(" + left / duration + ")";
    frame = requestAnimationFrame(tick);
  }
  function start(w = work()) {
    if (running || !alive) return;
    controls.ready();
    controls.focus();
    running = true;
    play(true);
    const manual = w.game === "cross" && (w.manual || controls.still());
    update({ ...w, manual });
    if (w.game === "cross" && !manual) {
      if (!duration) clock(w);
      last = performance.now();
      frame = requestAnimationFrame(tick);
    }
  }
  async function replace(w: Work, run = false) {
    const old = data.drafts[w.game];
    if (old && (old.moves || old.rows.length) && !await confirm(t.weaving.replace, t.weaving.restart)) return;
    if (!alive) return;
    pause();
    resetRow();
    pick(false);
    closeDetail();
    controls.leaveAlbum();
    store({ page: w.game, drafts: { ...data.drafts, [w.game]: w } });
    if (run) start(w);
  }
  function again(w: Work, next = false) {
    const index = (w.pattern + (next ? 1 : 0)) % patterns.length;
    void replace(startWork(w.game, index, next ? undefined : w.palette, w.ends), true);
  }
  function extend(w: Work) {
    const next = target(w.pattern, w.rows.length);
    void replace({ ...w, ...next, game: "free", points: 0, moves: 0 }, true);
  }
  function press(index: number) {
    if (!running || stuck()) return;
    const w = work(), n = patterns[w.pattern].shafts;
    if (index < 0 || index >= (free() ? n : n - 1)) return;
    const lift = free() ? w.lift ^ (1 << index) : swap(w.lift, index);
    if (!lift || lift === (1 << n) - 1 || lift === w.lift || puzzle() && !moves()) return;
    controls.focus();
    if (puzzle()) remember([...trail(), w.lift]);
    showTip(false);
    controls.pluck(false);
    update({ ...w, lift, moves: w.moves + 1 });
  }
  function undo() {
    controls.focus();
    const w = work();
    if (free()) {
      const last = w.rows.at(-1);
      if (last) update({ ...w, ...last, rows: w.rows.slice(0, -1) });
    } else if (puzzle() && trail().length) {
      update({ ...w, lift: trail().at(-1)!, moves: w.moves - 1 });
      remember(trail().slice(0, -1));
      showTip(false);
    }
  }
  function keydown(event: KeyboardEvent) {
    if (event.key === " " && event.target instanceof HTMLButtonElement) return;
    const key = event.key.toLowerCase();
    if (!/^[1-6 p]$/.test(key)) return;
    event.preventDefault();
    if (event.repeat) return;
    if (key === "p" || key === " " && !running) return running ? pause() : start();
    if (key === " ") commit();
    else press(Number(key) - 1);
  }
  return { page, navigate, work, draft, playing, puzzle, free, match, moves, stuck, goal, timed, update, press, undo,
    tip, showTip, trail, saved, failed, pick, picking, view, detail, closeDetail, pause, start, replace, again,
    extend, finish, commit, keydown, replay, animate, still: controls.still, setBar(el: HTMLElement) { bar = el; },
    dispose() { alive = false; } };
}
export type WeavingState = ReturnType<typeof createStudio>;
