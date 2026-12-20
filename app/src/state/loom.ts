import { createMemo, createSignal, onCleanup } from "solid-js";

import { advance, castOn, collect, readShelf, rhythm, tally, type Round, type Shelf } from "../lib/loom";
import { currentProfile, leavePending, profileKey } from "./pairing";

// Paint immediately but leave the last few milliseconds of simulation
// provisional. A queued release can then arrive after a paint and still
// be scored at the time it happened.
const INPUT_GRACE = 64;
function inputTime(stamp: number) {
  const now = performance.now();
  if (stamp > 1e12) stamp -= performance.timeOrigin;
  return stamp > 0 && stamp <= now ? stamp : now;
}

export function createLoom(paint: (r: Round, gaps: number[]) => void) {
  const key = profileKey("weft.glow");
  let shelf: Shelf;
  let damaged = false;
  try { shelf = readShelf(localStorage.getItem(key)); }
  catch { damaged = true; shelf = readShelf(null); }
  const [saved, publish] = createSignal(shelf);
  const [failed, setFailed] = createSignal(damaged);
  let round = shelf.round ?? fresh();
  let gaps = rhythm(round.seed);
  let frame = 0, last = 0;
  let running = false, down = false;
  const [piece, update] = createSignal(round);
  const [held, hold] = createSignal(false);
  const [playing, play] = createSignal(false);
  const [record, mark] = createSignal(false);
  const score = createMemo(() => tally(piece()));
  const paused = () => !playing() && !!saved().round;
  const draw = () => paint(round, gaps);
  function fresh() { return castOn(Math.floor(Math.random() * 0x100000000)); }
  let audio: AudioContext | undefined;
  onCleanup(() => {
    cancelAnimationFrame(frame);
    if (running) persist({ ...shelf, round });
    if (audio) void audio.close();
  });

  function persist(snapshot: Shelf) {
    if (damaged || !currentProfile()) return false;
    try {
      if (leavePending()) return false;
      localStorage.setItem(key, JSON.stringify(snapshot));
      return true;
    } catch { return false; }
  }
  function save(next: Shelf) {
    shelf = next;
    publish(shelf);
    setFailed(!persist(shelf));
  }
  function pluck(gap = 0, gold = false) {
    if (!shelf.sound) return;
    try {
      audio ??= new AudioContext();
      if (audio.state === "suspended") void audio.resume().catch(() => {});
      const voice = audio.createOscillator(), volume = audio.createGain(), now = audio.currentTime;
      voice.frequency.value = [220, 246.94, 293.66, 329.63, 369.99][Math.round(gap / 25)] * (gold ? 2 : 1);
      volume.gain.setValueAtTime(0, now);
      volume.gain.linearRampToValueAtTime(.045, now + .012);
      volume.gain.exponentialRampToValueAtTime(.0001, now + .29);
      voice.connect(volume).connect(audio.destination);
      voice.start();
      voice.stop(now + .3);
    } catch { save({ ...shelf, sound: false }); }
  }

  function stop() {
    cancelAnimationFrame(frame);
    running = down = false;
    play(false);
    hold(false);
    update(round);
  }
  function pause() {
    if (!running) return;
    stop();
    save({ ...shelf, round });
  }
  function sample(now: number) {
    if (!running || now <= last) return;
    const ms = now - last;
    if (ms > 250 + INPUT_GRACE) return pause();
    last = now;
    const before = round.picks;
    round = advance(round, down, ms, gaps);
    if (round.picks === before) return;
    const score = tally(round, gaps);
    if (score.grade !== "miss") pluck(gaps[before.length], score.grade !== "hit");
    if (score.done) {
      stop();
      mark(score.points > shelf.record);
      save(collect(shelf, round));
    } else {
      update(round);
      save({ ...shelf, round });
    }
  }
  function tick(now: number) {
    sample(now - INPUT_GRACE);
    paint(running ? advance(round, down, now - last, gaps) : round, gaps);
    if (running) frame = requestAnimationFrame(tick);
  }
  function press(stamp: number) {
    if (down) return;
    const now = inputTime(stamp);
    if (running) {
      sample(now);
      if (!running) return;
    } else {
      if (tally(round, gaps).done) {
        round = fresh();
        gaps = rhythm(round.seed);
        update(round);
        mark(false);
      }
      last = now + (shelf.round ? 500 : 0);
      running = true;
      play(true);
      save({ ...shelf, round });
      pluck();
      frame = requestAnimationFrame(tick);
    }
    down = true;
    hold(true);
  }
  function release(stamp: number) {
    if (!down) return;
    sample(inputTime(stamp));
    down = false;
    hold(false);
  }
  return {
    saved, failed, piece, score, record, playing, paused, held, draw, press, release, pause,
    sound() { save({ ...shelf, sound: !shelf.sound }); pluck(); },
    dock() { save({ ...shelf, dock: !shelf.dock }); },
  };
}
