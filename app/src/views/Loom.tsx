import { createEffect, createMemo, createSignal, For, onSettled, Show, untrack } from "solid-js";

import { touch } from "../lib/device";
import {
  advance, boosted, CAPACITY, castOn, collect, COLUMNS, finished, LIVES, PICKS, readCollection, route, ROWS, runScore,
  stitch, tally,
  type Collection, type Lane, type Piece, type Round,
} from "../lib/loom";
import { dialogTrail } from "../state/back";
import { sessionOf, threadNotice } from "../state/hub";
import { currentProfile, leavePending, profileKey } from "../state/pairing";
import { asking, confirm, narrow, revealSession, zoomed } from "../state/ui";
import { createStudio } from "../state/weaving";
import { t } from "../strings";
import { drawCloth, drawTrack } from "./loomArt";
import { GameTabs, Presets, Textile, Weaving, WovenAlbum } from "./Weaving";
import { Icon, IconButton } from "./ui";
import "../styles/loom.css";

const label = t.loom;
const modes = ["timed", "rush", "manual"] as const;
const result = (piece: Piece) => piece.rush ? label.points(runScore(piece).points) : label.score(tally(piece).score);
const title = (piece: Piece) => label.names[piece.seed % label.names.length];
const seed = () => Math.floor(Math.random() * 0x100000000);

function Cloth(props: { piece: Piece; preview?: boolean; small?: boolean }) {
  let canvas!: HTMLCanvasElement;
  createEffect(() => [props.piece, props.preview] as const, ([piece, sample]) => drawCloth(canvas, piece, sample));
  return <canvas class="loom-cloth" aria-label={title(props.piece)} ref={canvas}
    width={props.small ? 400 : 1200} height={props.small ? 252 : 756} />;
}

export function Loom(props: { onClose: () => void }) {
  const opener = document.activeElement;
  const key = profileKey("weft.loom");
  const motion = matchMedia("(prefers-reduced-motion: no-preference)");
  const colors = matchMedia("(forced-colors: active)");
  let shelf: Collection;
  let damaged = false;
  try {
    shelf = readCollection(localStorage.getItem(key));
  } catch {
    damaged = true;
    shelf = readCollection(null);
  }
  let round = shelf.round ?? castOn(seed());
  let path = route(round.seed, round.rush);
  let root!: HTMLElement;
  let track!: HTMLCanvasElement;
  let frame = 0, last = 0, resumeAt = 0, lift = round.lane ? 95 : 39;
  let running = false;
  let switchedOnPress = false;
  const [newRecord, setNewRecord] = createSignal(false);
  let audio: AudioContext | undefined;
  const [settings, setSettings] = createSignal(shelf);
  const [piece, setPiece] = createSignal(round);
  const [playing, setPlaying] = createSignal(false);
  const [still, setStill] = createSignal(!motion.matches);
  const [failed, setFailed] = createSignal(damaged);
  const [album, setAlbum] = createSignal(false);
  const [viewed, setViewed] = createSignal<Piece>();
  const [alert, setAlert] = createSignal<ReturnType<typeof threadNotice>>();
  const manual = () => still() || (!piece().rush && settings().manual);
  const mode = () => manual() ? "manual" : piece().rush ? "rush" : "timed";
  const challenge = createMemo(() => runScore(piece()));
  const lost = () => !!piece().rush && !challenge().lives;
  const done = () => piece().stitches.length === PICKS || lost();
  const paused = () => !!settings().round && !playing();
  const ready = () => !playing() && !paused() && !done();
  const score = createMemo(() => tally(piece()));
  const row = () => Math.floor(piece().stitches.length / COLUMNS) + 1;
  const hint = () => label.target(path[piece().stitches.length] === 0);
  const message = createMemo(() => {
    const note = alert();
    const session = note && sessionOf(note.id);
    if (session && session.unread && !session.archived && session.notice === note?.ticket) return session;
  });

  function save(change: Partial<Collection>) {
    shelf = { ...shelf, ...change };
    setSettings(shelf);
    try {
      if (damaged || leavePending() || !currentProfile()) return;
      localStorage.setItem(key, JSON.stringify(shelf));
      setFailed(false);
    } catch { setFailed(true); }
  }

  // Only start an audio context in a user gesture. A short, quiet
  // plucked note marks a hit, rising a fifth at the end of the pass.
  function tune() {
    if (!shelf.sound) return;
    try {
      audio ??= new AudioContext();
      if (audio.state === "suspended") void audio.resume().catch(() => {});
    } catch { save({ sound: false }); }
  }
  function pluck(high: boolean) {
    if (!shelf.sound || audio?.state !== "running") return;
    const voice = audio.createOscillator(), volume = audio.createGain(), now = audio.currentTime;
    voice.frequency.value = high ? 440 : 293.66;
    volume.gain.setValueAtTime(0, now);
    volume.gain.linearRampToValueAtTime(.045, now + .012);
    volume.gain.exponentialRampToValueAtTime(.0001, now + .29);
    voice.connect(volume).connect(audio.destination);
    voice.start();
    voice.stop(now + .3);
  }

  // The frame clock never drives a component update. Publish only a
  // crossing, a pause or a finish. The shuttle can change side in between.
  const paint = () => drawTrack(track, round, path, lift, colors.matches);
  const focus = () => root.focus({ preventScroll: true });
  const studio = createStudio({
    focus, pluck, still, leaveAlbum: () => setAlbum(false),
    ready: () => { setAlert(undefined); tune(); },
  });
  const classic = () => studio.page() === "shuttle";
  const nested = () => album() || studio.picking() || !!studio.detail();
  const heading = () => studio.picking() ? t.weaving.presets : studio.detail() ? t.weaving.record :
    album() ? label.album : t.weaving.title;
  function pause() {
    studio.pause();
    if (!running) return;
    cancelAnimationFrame(frame);
    running = false;
    setPlaying(false);
    setPiece(round);
    save({ round });
  }
  function update(next: Round) {
    const crossed = next.stitches !== round.stitches;
    round = next;
    if (!crossed) return;
    setPiece(next);
    const count = next.stitches.length;
    if (!next.stitches.endsWith("0")) pluck(next.stitches.endsWith("2") || count % COLUMNS === 0);
    if (finished(next)) {
      setNewRecord(!!next.rush && runScore(next).points > (shelf.record ?? 0));
      running = false;
      setPlaying(false);
      save(collect(shelf, next));
      focus();
    } else save({ round: next });
  }
  function tick(now: number) {
    if (!running) return;
    const elapsed = Math.max(0, now - last);
    if (elapsed > 500) return pause();
    if (now > resumeAt) update(advance(round, path, now - Math.max(last, resumeAt)));
    last = now;
    const target = round.lane ? 95 : 39;
    lift += (target - lift) * (1 - Math.exp(-elapsed / 38));
    if (!running) return;
    paint();
    frame = requestAnimationFrame(tick);
  }
  function prepare(next: number, rush = !!round.rush && !still()) {
    round = castOn(next, rush);
    path = route(next, rush);
    lift = 39;
    setPiece(round);
    paint();
  }
  function start() {
    if (running) return;
    focus();
    tune();
    setAlert(undefined);
    if (done()) prepare(round.rush ? round.seed : seed());
    // Reduced motion can be enabled in the middle of a timed challenge.
    // Keep the cloth, but manual steps cannot contribute to a timed record.
    if (round.rush && still()) {
      round = { ...round, rush: undefined, stitches: round.stitches.replaceAll("2", "1") };
      path = route(round.seed);
      setPiece(round);
    }
    if (manual()) round = { ...round, phase: 0 };
    running = true;
    setPlaying(true);
    save({ round });
    if (manual()) {
      lift = round.lane ? 95 : 39;
      paint();
    } else {
      last = performance.now();
      resumeAt = last + (round.stitches.length || round.phase ? 600 : 0);
      frame = requestAnimationFrame(tick);
    }
  }
  function act(lane?: Lane) {
    if (!running) return start();
    if (manual()) {
      if (lane === undefined) return;
      lift = lane ? 95 : 39;
      update(stitch(round, path, lane));
      if (running) paint();
    } else {
      round = { ...round, lane: lane ?? (round.lane ? 0 : 1) };
    }
  }
  function back() {
    if (studio.detail()) studio.closeDetail();
    else if (studio.picking()) studio.pick(false);
    else if (viewed()) setViewed(undefined);
    else if (album()) setAlbum(false);
    else return props.onClose();
    focus();
  }
  const layers = () => [album(), viewed(), studio.picking(), studio.detail()] as const;
  createEffect(layers, ([open, view, picker, detail]) => {
    const trail = [];
    if (open) trail.push(() => setAlbum(false));
    if (view) trail.push(() => setViewed(undefined));
    if (picker) trail.push(() => studio.pick(false));
    if (detail) trail.push(studio.closeDetail);
    dialogTrail(trail);
    return () => { dialogTrail([]); };
  });
  const previous = untrack(threadNotice);
  createEffect(threadNotice, note => {
    if (!note || note === previous) return;
    pause();
    setAlert(note);
  });
  createEffect(() => asking() || zoomed(), open => { if (open) pause(); });
  onSettled(() => {
    focus();
    paint();
    const outside = (event: Event) => { if (!root.contains(event.target as Node)) pause(); };
    const changing = () => {
      pause();
      setStill(!motion.matches);
      if (!motion.matches && round.rush && !shelf.round) prepare(round.seed, false);
    };
    const hidden = () => { if (document.hidden) pause(); };
    const listeners = new AbortController();
    const options = { signal: listeners.signal };
    window.addEventListener("blur", pause, options);
    window.addEventListener("pagehide", pause, options);
    document.addEventListener("visibilitychange", hidden, options);
    document.addEventListener("pointerdown", outside, { ...options, capture: true });
    document.addEventListener("focusin", outside, options);
    motion.addEventListener("change", changing, options);
    colors.addEventListener("change", paint, options);
    return () => {
      listeners.abort();
      studio.dispose();
      pause();
      if (audio) void audio.close().catch(() => {});
      if (opener instanceof HTMLElement && opener.isConnected && document.activeElement === document.body) {
        opener.focus({ preventScroll: true });
      }
    };
  });

  const keydown = (event: KeyboardEvent) => {
    if (event.isComposing || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === "Escape") {
      event.preventDefault();
      return back();
    }
    if (nested()) return;
    if (!classic()) return studio.keydown(event);
    if (event.target instanceof Element && event.target.closest(".weave-tabs")) return;
    if (event.key === " " && event.target instanceof HTMLButtonElement) return;
    if (![" ", "ArrowUp", "ArrowDown", "p", "P"].includes(event.key)) return;
    event.preventDefault();
    if (event.repeat) return;
    if (event.key.toLowerCase() === "p") return running ? pause() : start();
    act(event.key === " " ? undefined : event.key === "ArrowUp" ? 0 : 1);
  };
  const switchMode = async (next: typeof modes[number]) => {
    if (next === mode()) return;
    const rush = next === "rush";
    if (rush !== !!round.rush) {
      if (round.stitches && paused() && !await confirm(label.discard, label.restart)) return;
      if (!root.isConnected) return;
      prepare(round.seed, rush);
      save({ round: undefined, manual: next === "manual" });
    } else save({ manual: next === "manual" });
    focus();
  };
  const primary = () => playing() ? label.switch : done() ? piece().rush ? label.retry : label.again :
    paused() ? label.resume : piece().rush ? label.race : label.weave;
  const rule = () => manual() ? label.step : touch ? label.touch : label.key;
  const feedback = () => {
    if (paused()) return label.practice;
    if (piece().stitches.endsWith("0")) return label.miss;
    if (challenge().refilled) return label.refill;
    if (boosted(piece())) return label.boost;
    return label.streak(score().streak);
  };
  const modeSummary = () => {
    if (!piece().rush) return rule();
    if (done() && newRecord()) return label.newRecord;
    const record = settings().record;
    return record ? label.record(record) : label.spools;
  };
  const showAlbum = () => { pause(); setAlbum(true); focus(); };
  return (
    <section ref={root} tabindex={-1} class={{ loom: true, docked: settings().dock }}
      aria-label={t.weaving.title} onKeyDown={keydown}>
      <header class="loom-head">
        <Show when={nested()} fallback={<Icon name="shuttle" />}>
          <IconButton icon="back" label={studio.detail() && album() ? label.album : label.back} onClick={back} />
        </Show>
        <h2>{heading()}</h2>
        <span class="grow" />
        <Show when={!nested()}>
          <IconButton icon={settings().sound ? "sound" : "muted"} label={settings().sound ? label.mute : label.sound}
            onClick={() => { save({ sound: !shelf.sound }); tune(); pluck(false); focus(); }} />
          <IconButton icon="tiles" label={label.album} onClick={showAlbum} />
        </Show>
        <Show when={!narrow()}>
          <span class="loom-layout">
            <IconButton icon={settings().dock ? "expand" : "columns"} label={settings().dock ? label.float : label.dock}
              onClick={() => { save({ dock: !shelf.dock }); focus(); }} />
          </span>
        </Show>
        <IconButton icon="close" label={t.common.close} onClick={props.onClose} />
      </header>
      <Show when={message()}>{session =>
        <button class="loom-notice" type="button" onClick={() => { props.onClose(); revealSession(session().id); }}>
          <span role="status">{session().question_seq !== undefined || session().state === "needs_input" ?
            label.pending : t.settings.noticeState[session().state]}</span>
          <bdi>{session().title}</bdi><strong>{label.read}</strong>
        </button>
      }</Show>
      <Show when={failed() || studio.failed()}><small role="alert">{label.failed}</small></Show>
      <Show when={!nested()}>
        <Show when={!studio.playing() && !playing()}>
          <GameTabs page={studio.page()} onChange={studio.navigate} />
        </Show>
        <Show when={!classic()}><Weaving studio={studio} /></Show>
      </Show>
      <Show when={studio.picking()}><Presets studio={studio} /></Show>
      <Show when={studio.detail()}>{w => <Textile work={w()} studio={studio} />}</Show>
      <div class="loom-game" hidden={nested() || !classic()}>
        <div class="loom-art">
          <div class="loom-title">
            <strong>{title(piece())}</strong>
            <Show when={ready()} fallback={
              <span>{lost() ? label.broken : done() ? label.complete : paused() ?
                label.paused : label.row(row(), ROWS)}</span>
            }>
              <IconButton icon="refresh" label={label.next} onClick={() => prepare((round.seed + 1) >>> 0)} />
            </Show>
          </div>
          <Cloth piece={piece()} preview={ready()} />
        </div>
        <div class="loom-play">
          <div class="loom-score">
            <Show when={ready()} fallback={
              <Show when={piece().rush} fallback={<>
                <strong>{label.progress(score().score, PICKS)}</strong>
                <span class="grow" />
                <span>{done() ? label.best(score().best) : piece().stitches.endsWith("0") ?
                  label.miss : label.streak(score().streak)}</span>
              </>}>
                <strong>{label.points(challenge().points)}</strong>
                <Show when={!done()} fallback={<span>{label.goldCount(challenge().gold)}</span>}>
                  <span class="loom-multiplier">×{challenge().multiplier}</span>
                  <span class="grow" />
                  <span class="loom-lives" role="img" aria-label={label.lives(challenge().lives)}>
                    <For each={Array.from({ length: LIVES }, (_, i) => i)}>{i =>
                      <i class={{ empty: i >= challenge().lives }} />
                    }</For>
                  </span>
                </Show>
              </Show>
            }>
              <span>{piece().rush ? label.goldRule : label.rule}</span>
            </Show>
          </div>
          <button type="button" class="loom-board" hidden={done()}
            aria-label={manual() && playing() ? hint() : primary()}
            onPointerDown={e => {
              if (!e.isPrimary || e.button !== 0) return;
              switchedOnPress = running && !manual();
              if (switchedOnPress) act();
            }}
            onClick={e => {
              if (switchedOnPress && e.detail) return focus();
              const box = e.currentTarget.getBoundingClientRect();
              act(manual() ? e.clientY < box.top + box.height / 2 ? 0 : 1 : undefined);
              focus();
            }}>
            <canvas ref={track} width="1200" height="402" />
          </button>
          <Show when={done()}>
            <Show when={lost()} fallback={
              <button class="loom-saved" type="button" onClick={showAlbum}><Icon name="tiles" />{label.saved}</button>
            }>
              <p class="loom-result">{label.reached(piece().stitches.length, PICKS)}</p>
            </Show>
          </Show>
          <div class="loom-options" hidden={done() && still()}>
            <Show when={!playing() && !still()} fallback={
              <span aria-live={manual() ? "polite" : "off"}>
                {piece().rush ? feedback() : manual() && playing() ? hint() : rule()}
              </span>
            }>
              <div role="group" aria-label={label.mode}>
                <For each={modes}>{name =>
                  <button type="button" aria-pressed={mode() === name ? "true" : "false"}
                    onClick={() => void switchMode(name)}>{label[name]}</button>
                }</For>
              </div>
              <span>{modeSummary()}</span>
            </Show>
          </div>
          <Show when={piece().rush && !done() && !still() && !message()}>
            <p class="loom-result">{playing() ? label.goldCount(challenge().gold) : label.combo}</p>
          </Show>
          <div class="loom-actions">
            <Show when={playing()} fallback={<>
              <Show when={done() && piece().rush}>
                <button class="loom-other" type="button" onClick={() => { prepare(seed()); focus(); }}>
                  {label.next}
                </button>
              </Show>
              <button type="button" class="loom-main" onClick={start}>{primary()}</button>
            </>}>
              <IconButton icon="pause" label={label.pause} onClick={() => { pause(); focus(); }} />
              <Show when={manual()} fallback={
                <button type="button" class="loom-main"
                  onPointerDown={e => { if (e.isPrimary && e.button === 0) act(); }}
                  onClick={e => { if (!e.detail) act(); focus(); }}>{label.switch}</button>
              }>
                <button type="button" class="loom-main" onClick={() => act(0)}>{label.upper}</button>
                <button type="button" class="loom-main" onClick={() => act(1)}>{label.lower}</button>
              </Show>
            </Show>
          </div>
        </div>
      </div>
      <Show when={album() && !studio.detail()}>
        <div class="loom-album">
          <Show when={viewed()} fallback={<>
            <WovenAlbum studio={studio} />
            <Show when={settings().pieces.length || !studio.saved().pieces.length}>
              <p>{settings().pieces.length ? label.title + " · " + label.kept(CAPACITY) : label.empty}</p>
            </Show>
            <For each={settings().pieces}>{piece =>
              <button type="button" onClick={() => { setViewed(piece); focus(); }}>
                <Cloth piece={piece} small />
                <span>{title(piece)}</span><small>{result(piece)}</small>
              </button>
            }</For>
          </>}>{entry => <figure>
            <Cloth piece={entry()} />
            <figcaption><strong>{title(entry())}</strong>
              <p>{result(entry())} · {label.best(tally(entry()).best)}</p>
            </figcaption>
          </figure>}</Show>
        </div>
      </Show>
    </section>
  );
}
