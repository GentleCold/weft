import { createSignal, onCleanup } from "solid-js";

import { apply, command, HZ, KEEP, readShelf, REDRAW, Rush, SELECT, type Shelf, type Skill } from "../lib/loom";
import { pilot } from "../lib/pilot";
import { currentProfile, leavePending, profileKey } from "./pairing";

export function createLoom(
  paint: (r: Rush, mix: number) => void, direction: () => number | undefined, reset: () => void, smooth = () => false,
) {
  const key = profileKey("weft.expedition");
  let shelf: Shelf;
  let damaged = false;
  try {
    const raw = localStorage.getItem(key);
    shelf = readShelf(raw);
    if (raw === null) {
      // Keep preferences across rulesets. Old replays belong to the old simulation.
      try {
        const previous = readShelf(localStorage.getItem(profileKey("weft.rush")));
        shelf.dock = previous.dock;
        shelf.sound = previous.sound;
      } catch { /* The album reports unreadable earlier work. */ }
    }
  } catch { damaged = true; shelf = readShelf(null); }
  const [saved, publish] = createSignal(shelf);
  const [failed, setFailed] = createSignal(damaged);
  const [playing, play] = createSignal(false);
  const [restoring, restore] = createSignal(!!shelf.round);
  const [automatic, automate] = createSignal(false);
  const [picked, showPick] = createSignal<{ skill: Skill; until: number }>();
  const [record, mark] = createSignal(false);
  let game = new Rush(shelf.round?.seed ?? seed(), shelf.round?.gate);
  let moves = shelf.round?.moves ?? "";
  let running = false, dash = false, frame = 0, timer = 0, last = 0, elapsed = 0;
  let lastPaint = 0;
  let audio: AudioContext | undefined;
  const [snapshot, update] = createSignal(game, { equals: false });
  function seed() { return Math.floor(Math.random() * 0x100000000); }
  function sound(note: number) {
    if (!shelf.sound) return;
    try {
      audio ??= new AudioContext();
      if (audio.state === "suspended") void audio.resume().catch(() => {});
      const voice = audio.createOscillator(), volume = audio.createGain(), now = audio.currentTime;
      voice.frequency.value = [196, 246.94, 293.66, 329.63, 392, 493.88][note];
      volume.gain.setValueAtTime(0, now);
      volume.gain.linearRampToValueAtTime(.034, now + .01);
      volume.gain.exponentialRampToValueAtTime(.0001, now + .26);
      voice.connect(volume).connect(audio.destination);
      voice.start();
      voice.stop(now + .27);
    } catch {
      shelf.sound = false;
      save();
    }
  }
  function persist() {
    const gate = game.checkpoint;
    const round = (moves || gate) && !game.done ? { seed: game.seed, moves, gate } : undefined;
    shelf = { ...shelf, round };
    if (damaged || restoring() || !currentProfile()) return false;
    try {
      if (leavePending()) return false;
      localStorage.setItem(key, JSON.stringify(shelf));
      return true;
    } catch { return false; }
  }
  function save() {
    setFailed(!persist());
    publish(shelf);
  }
  function draw() { paint(game, 1); }
  function manual() {
    automate(false);
    showPick(undefined);
  }
  function pause() {
    manual();
    reset();
    stop();
  }
  function stop() {
    dash = false;
    if (!running) return;
    cancelAnimationFrame(frame);
    running = false;
    play(false);
    update(game);
    save();
  }
  function input(code: number) {
    const previous = game.checkpoint;
    if (!apply(game, code)) return false;
    moves = previous === game.checkpoint ? moves + String.fromCharCode(48 + code) : "";
    return true;
  }
  function autoPick() {
    const code = pilot(game);
    const skill = game.choices[code - SELECT];
    if (!input(code)) return;
    if (skill) showPick({ skill, until: game.time + 1.45 });
    save();
  }
  function finish() {
    mark(game.points > shelf.record);
    shelf.record = Math.max(shelf.record, game.points);
    shelf.pieces = [game.piece(), ...shelf.pieces].slice(0, KEEP);
    sound(game.won ? 5 : 0);
    if (running) pause();
    else { reset(); update(game); save(); }
  }
  function tick(now: number) {
    if (!running) return;
    if (now - last > 350) return pause();
    elapsed += Math.max(0, now - last) * HZ;
    last = now;
    // Insert a visual frame between simulation ticks on faster displays.
    // Reduced-motion and slow displays only need the authoritative frames.
    if (elapsed < 1000) {
      if (smooth() && game.tick && now - lastPaint >= 13) {
        paint(game, elapsed / 1000);
        lastPaint = now;
      }
      frame = requestAnimationFrame(tick);
      return;
    }
    const step = Math.floor(game.tick / 3), loops = game.loops, hp = game.hp, kills = game.kills;
    while (elapsed >= 1000) {
      elapsed -= 1000;
      input(automatic() ? pilot(game) : command(direction(), dash));
      dash = false;
      if (game.choosing && automatic()) { autoPick(); sound(4); }
      if (game.choosing || game.done) break;
    }
    if (game.done) {
      finish();
    } else if (game.choosing) {
      sound(4);
      // The player may still be holding a chord or steering with one finger.
      stop();
    } else {
      if (game.loops !== loops) sound(5);
      else if (game.hp < hp) sound(0);
      else if (Math.floor(game.kills / 4) > Math.floor(kills / 4)) sound(1 + game.kills % 3);
      if (Math.floor(game.tick / 3) !== step || game.hp !== hp || game.loops !== loops) update(game);
      frame = requestAnimationFrame(tick);
    }
    lastPaint = now;
    paint(game, running && smooth() ? elapsed / 1000 : 1);
  }
  function start() {
    if (running || restoring() || game.choosing) return;
    if (game.done) {
      game = new Rush(seed());
      moves = "";
      mark(false);
    }
    running = true;
    lastPaint = last = performance.now();
    elapsed = 0;
    update(game);
    play(true);
    sound(2);
    frame = requestAnimationFrame(tick);
  }
  function toggle() {
    if (restoring()) return;
    if (automatic()) return manual();
    reset();
    dash = false;
    automate(true);
    if (game.choosing) autoPick();
    if (!running) start();
  }
  function choose(code: number) {
    if (restoring() || !game.choosing || !input(code)) return;
    if (game.done) return finish();
    update(game);
    save();
    if (code === REDRAW) sound(3);
    else start();
  }
  // Replay only a bounded slice at a time. Never write a partial replay.
  let cursor = 0;
  function resume() {
    const deadline = performance.now() + 6;
    while (cursor < moves.length) {
      if (!apply(game, moves.charCodeAt(cursor++) - 48) || game.done || game.checkpoint !== shelf.round?.gate) {
        damaged = true;
        setFailed(true);
        game = new Rush(seed());
        moves = "";
        break;
      }
      if (performance.now() >= deadline) { timer = window.setTimeout(resume, 0); return; }
    }
    restore(false);
    update(game);
    draw();
  }
  if (shelf.round) timer = window.setTimeout(resume, 0);
  onCleanup(() => {
    clearTimeout(timer);
    cancelAnimationFrame(frame);
    if (running) persist();
    if (audio) void audio.close();
  });
  return {
    saved, failed, playing, restoring, record, snapshot, draw, pause, start,
    automatic, toggle, manual, picked,
    dash() { if (running) { manual(); dash = true; } },
    choose(index: number) { choose(SELECT + index); },
    redraw() { choose(REDRAW); },
    sound() { shelf.sound = !shelf.sound; save(); sound(3); },
    dock() { shelf.dock = !shelf.dock; save(); },
  };
}
