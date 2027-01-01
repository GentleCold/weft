import { createSignal, onCleanup } from "solid-js";

import {
  apply, command, daySeed, HZ, KEEP, readShelf, REDRAW, ROLL_OVER, Rush, SELECT, validateReplays,
  type Shelf, type Skill, type Tape,
} from "../lib/loom";
import { pilot } from "../lib/pilot";
import { currentProfile, leavePending, profileKey } from "./pairing";

export const journalKey = () => profileKey("weft.interruptedRush");
export const rushJournal = () => localStorage.getItem(journalKey());
export function retireJournal(entry: string | null) {
  if (entry !== null && rushJournal() === entry) localStorage.removeItem(journalKey());
}

// A closing document cannot await the profile lock. A checkpoint supersedes
// only the save it was based on, including when another window is still open.
// Undefined means there is nothing to apply. Null reserves an unreadable record for explicit recovery.
export function interruptedRush(base: string | null, entry = rushJournal()) {
  if (entry === null) return;
  try {
    const recovery = JSON.parse(entry);
    if (Object.keys(recovery).length !== 2 || typeof recovery.raw !== "string" ||
        recovery.base !== null && typeof recovery.base !== "string") return null;
    readShelf(recovery.raw);
    if (recovery.base === base && recovery.raw !== base) return recovery.raw as string;
  } catch { return null; }
}

export function localShelf(raw: string | null) {
  const shelf = readShelf(raw);
  // Keep preferences across rulesets. Old replays belong to the old simulation.
  if (raw === null) {
    try {
      const previous = readShelf(localStorage.getItem(profileKey("weft.expedition")) ??
        localStorage.getItem(profileKey("weft.rush")), true);
      shelf.dock = previous.dock;
      shelf.sound = previous.sound;
    } catch { /* The album reports unreadable earlier work. */ }
  }
  return shelf;
}

export function createLoom(
  paint: (r: Rush, mix: number) => void, direction: () => number | undefined, reset: () => void, smooth = () => false,
  checkpoint?: (played?: string) => void, trackResume?: (raw: string) => (valid: boolean) => void,
) {
  const key = profileKey("weft.tide");
  let shelf: Shelf;
  let initialJournal: string | null = null, malformed = false;
  let damaged = false, stored: string | null = null, pending: string | undefined;
  try {
    const raw = localStorage.getItem(key);
    stored = raw;
    shelf = localShelf(raw);
    initialJournal = rushJournal();
    const recovery = interruptedRush(raw, initialJournal);
    malformed = recovery === null;
    pending = recovery ?? undefined;
    if (pending) shelf = readShelf(pending);
  } catch { damaged = true; shelf = readShelf(null); }
  let staged = pending, recovering = !!pending;
  function journalConflict(other: string | null | undefined, raw: string, latest: string | null) {
    // Another window can consume the journal and then explicitly restore its old base.
    if (recovering && latest !== raw && other !== staged) return true;
    return other !== undefined && other !== staged && other !== raw;
  }
  const [saved, publish] = createSignal(shelf);
  const [failed, setFailed] = createSignal(damaged);
  const [conflict, setConflict] = createSignal(malformed);
  const [alternative, setAlternative] = createSignal<{ latest: string | null }>();
  const [badRecovery, setBadRecovery] = createSignal(malformed);
  const [unsaved, setUnsaved] = createSignal(!!pending);
  const [playing, play] = createSignal(false);
  const [restoring, restore] = createSignal(!!shelf.round || !!pending);
  const [automatic, automate] = createSignal(false);
  const [picked, showPick] = createSignal<{ skill: Skill; until: number }>();
  const [daily, setDay] = createSignal<number | undefined>(shelf.round?.day);
  const [replay, setReplay] = createSignal<Tape>();
  const [fast, speed] = createSignal(false);
  const [record, mark] = createSignal(false);
  let game = new Rush(shelf.round?.seed ?? seed(), shelf.round?.gate);
  let origin = shelf.round?.gate;
  let playback: Tape | undefined;
  let index = 0;
  let moves = shelf.round?.moves ?? "";
  let running = false, dash = false, frame = 0, timer = 0, last = 0, elapsed = 0;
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
  function tape(): Tape { return { seed: game.seed, moves, gate: origin, day: daily() }; }
  let disposed = false;
  let writing: Promise<void> | undefined;
  function store(raw: string, base = stored) {
    pending = raw;
    const reject = () => { if (!disposed && raw === pending) setFailed(true); };
    const commit = () => {
      if (raw !== pending) return;
      if (!currentProfile() || leavePending()) return reject();
      const latest = localStorage.getItem(key);
      const entry = rushJournal(), other = interruptedRush(latest, entry);
      const interrupted = journalConflict(other, raw, latest);
      if (latest !== base && latest !== raw || interrupted) {
        readShelf(latest);
        if (!disposed) {
          setAlternative(interrupted ? undefined : { latest });
          setConflict(true);
        }
        return;
      }
      localStorage.setItem(key, raw);
      stored = raw;
      pending = undefined;
      recovering = false;
      if (!disposed) {
        setAlternative(undefined);
        setConflict(false);
        setUnsaved(false);
        setFailed(false);
      }
      if (checkpoint) queueMicrotask(() => checkpoint(raw));
      retireJournal(entry);
      staged = undefined;
    };
    try {
      if (navigator.locks) writing = navigator.locks.request(key, commit).catch(reject);
      else commit();
    } catch { reject(); }
  }
  function persist() {
    const round = playback ? shelf.round : (moves || origin) && !game.done ? tape() : undefined;
    shelf = { ...shelf, round };
    if (!disposed) setUnsaved(true);
    if (damaged || restoring()) {
      if (!disposed) setFailed(true);
      return;
    }
    store(JSON.stringify(shelf));
  }
  function stage() {
    if (!pending || pending === staged || damaged) return;
    try {
      if (currentProfile() && !leavePending() && localStorage.getItem(key) === stored) {
        const other = interruptedRush(stored);
        if (journalConflict(other, pending, stored)) {
          if (!disposed) setConflict(true);
          return;
        }
        if (pending === stored) {
          if (other === staged && staged) localStorage.removeItem(journalKey());
          return;
        }
        localStorage.setItem(journalKey(), JSON.stringify({ base: stored, raw: pending }));
        staged = pending;
      }
    } catch { if (!disposed) setFailed(true); }
  }
  function pagehide() {
    pause();
    stage();
  }
  // Explicit dismissal can wait for the lock. A document shutdown still uses the journal.
  async function prepareClose() {
    pause();
    await writing;
    if (!unsaved()) return true;
    if (!pending || pending !== staged || conflict()) return false;
    try { return localStorage.getItem(key) === stored && interruptedRush(stored) === pending; }
    catch { return false; }
  }
  function save() {
    persist();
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
    if (!playback) save();
  }
  function input(code: number) {
    const previous = game.checkpoint;
    if (!apply(game, code)) return false;
    moves += String.fromCharCode(48 + code);
    if (previous !== game.checkpoint && moves.length > ROLL_OVER) {
      origin = game.checkpoint;
      moves = "";
    }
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
    const run = { ...tape(), points: game.points };
    if (!shelf.best || run.points > shelf.record) shelf.best = run;
    if (run.day !== undefined && (!shelf.daily || run.day > shelf.daily.day! ||
        run.day === shelf.daily.day && run.points > shelf.daily.points)) shelf.daily = run;
    mark(game.points > shelf.record);
    shelf.record = Math.max(shelf.record, game.points);
    shelf.pieces = [game.piece(), ...shelf.pieces].slice(0, KEEP);
    sound(game.won ? 5 : 0);
    if (running) pause();
    else { reset(); update(game); save(); }
  }
  function change(next?: Tape, preview = false) {
    if (running || restoring() || !playback && game.tick && !game.done) return;
    game = new Rush(next?.seed ?? seed(), next?.gate);
    origin = next?.gate;
    moves = "";
    if (!preview) setDay(next?.day);
    mark(false);
    update(game);
    draw();
  }
  function watch(tape?: Tape) {
    if (restoring() || !playback && game.tick && !game.done) return;
    pause();
    change(tape ?? (daily() === undefined ? undefined : today()), !!tape);
    index = 0;
    playback = tape;
    setReplay(tape);
    speed(false);
    if (tape) start();
  }
  function tick(now: number) {
    if (!running) return;
    if (now - last > 350) return pause();
    elapsed += Math.max(0, now - last) * HZ * (playback && fast() ? 3 : 1);
    last = now;
    // The display clock drives interpolation. Only fixed ticks consume input.
    if (elapsed < 1000) {
      if (smooth() && game.tick) paint(game, elapsed / 1000);
      frame = requestAnimationFrame(tick);
      return;
    }
    const step = Math.floor(game.tick / 3), loops = game.loops, hp = game.hp, kills = game.kills;
    while (elapsed >= 1000) {
      elapsed -= 1000;
      if (playback) {
        do {
          const ok = apply(game, playback.moves.charCodeAt(index++) - 48);
          if (!ok || game.done || index === playback.moves.length) {
            if (!ok || !game.done || index !== playback.moves.length) setFailed(true);
            return watch();
          }
        } while (game.choosing);
        continue;
      }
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
    paint(game, running && smooth() ? elapsed / 1000 : 1);
  }
  function start() {
    if (running || restoring() || conflict() || game.choosing) return;
    if (game.done || !playback && !game.tick && daily() !== undefined && daily() !== today().day) {
      change(daily() === undefined ? undefined : today());
    }
    running = true;
    last = performance.now();
    elapsed = 0;
    update(game);
    play(true);
    sound(2);
    frame = requestAnimationFrame(tick);
  }
  function toggle() {
    if (restoring() || playback) return;
    if (automatic()) return manual();
    reset();
    dash = false;
    automate(true);
    if (game.choosing) autoPick();
    if (!running) start();
  }
  function choose(code: number) {
    if (restoring() || playback || !game.choosing || !input(code)) return;
    if (game.done) return finish();
    update(game);
    save();
    if (code === REDRAW) sound(3);
    else start();
  }
  // Replay only a bounded slice at a time. Never write a partial replay.
  function invalidRecovery() {
    pending = undefined;
    damaged = true;
    setBadRecovery(true);
    setConflict(true);
    setUnsaved(false);
    restore(false);
  }
  function reload(reopen: () => void) {
    try {
      if (badRecovery() && currentProfile() && !leavePending() && localStorage.getItem(key) === stored) {
        retireJournal(initialJournal);
        checkpoint?.();
      }
      reopen();
    } catch { setFailed(true); }
  }
  const finishResume = stored && shelf.round && !pending ? trackResume?.(stored) : undefined;
  let cursor = 0;
  function resume() {
    const deadline = performance.now() + 6;
    while (cursor < moves.length) {
      if (!apply(game, moves.charCodeAt(cursor++) - 48) || game.done) {
        if (pending) return invalidRecovery();
        damaged = true;
        setFailed(true);
        game = new Rush(seed());
        moves = "";
        break;
      }
      if (performance.now() >= deadline) { timer = window.setTimeout(resume, 0); return; }
    }
    restore(false);
    finishResume?.(!damaged);
    if (pending && !damaged) store(pending);
    update(game);
    draw();
  }
  function today() {
    const day = Math.floor(Date.now() / 86400000);
    return { day, seed: daySeed(day), moves: "" };
  }
  if (pending) {
    void validateReplays({ daily: shelf.daily, best: shelf.best }, () => !disposed).then(
      () => { if (!disposed) resume(); },
      () => { if (!disposed) invalidRecovery(); },
    );
  } else if (shelf.round) timer = window.setTimeout(resume, 0);
  onCleanup(() => {
    clearTimeout(timer);
    cancelAnimationFrame(frame);
    disposed = true;
    finishResume?.(false);
    if (running && !playback) persist();
    stage();
    if (audio) void audio.close();
  });
  return {
    saved, failed, conflict, unsaved, playing, restoring, record, snapshot, draw, pause, pagehide, prepareClose, start,
    revision: () => stored,
    settled: () => writing,
    badRecovery, reload, alternative,
    keep() {
      const other = alternative();
      // The other window may have received another revision while the choice was visible.
      if (other && pending && !disposed) store(pending, other.latest);
    },
    discard() { pending = undefined; },
    automatic, toggle, manual, picked, daily, watch, replay, fast,
    faster() { speed(!fast()); },
    mode(challenge: boolean) { if (!playback) change(challenge ? today() : undefined); },
    dash() { if (running && !playback) { manual(); dash = true; } },
    choose(index: number) { choose(SELECT + index); },
    redraw() { choose(REDRAW); },
    sound() { shelf.sound = !shelf.sound; save(); sound(3); },
    replace(raw: string, resumed?: Rush) {
      // The sync layer has validated every tape and waits for the current run to stop.
      stored = raw;
      shelf = readShelf(raw);
      publish(shelf);
      mark(false);
      manual();
      const round: Tape | undefined = shelf.round ?? (daily() === undefined ? undefined : today());
      setDay(round?.day);
      game = resumed ?? new Rush(round?.seed ?? seed(), round?.gate);
      origin = shelf.round?.gate;
      moves = shelf.round?.moves ?? "";
      cursor = resumed ? moves.length : 0;
      restore(true);
      resume();
    },
  };
}
