import { createEffect, createMemo, createSignal, onSettled, Show, untrack } from "solid-js";

import { LIVES, PICKS } from "../lib/loom";
import { dialogTrail } from "../state/back";
import { sessionOf, threadNotice } from "../state/hub";
import { createLoom } from "../state/loom";
import { asking, narrow, revealSession, zoomed } from "../state/ui";
import { t } from "../strings";
import { painter, ribbon } from "./glow";
import { touch } from "../lib/device";
import { Icon, IconButton } from "./ui";
import { Album, FabricView, Textile, woven, type Artwork } from "./Weaving";
import "../styles/loom.css";

const label = t.loom;
export function Loom(props: { onClose: () => void }) {
  const opener = document.activeElement;
  const motion = matchMedia("(prefers-reduced-motion: no-preference)");
  const [still, setStill] = createSignal(!motion.matches);
  const [album, setAlbum] = createSignal(false);
  const [viewed, view] = createSignal<Artwork>();
  let root!: HTMLElement, canvas!: HTMLCanvasElement, cloth!: HTMLCanvasElement;
  const draw = painter();
  const game = createLoom((round, gaps) => draw(canvas, round, gaps, still()));
  const { score, saved, playing, paused } = game;
  const done = () => score().done;
  const action = () => playing() ? game.held() ? label.release : label.hold :
    done() ? label.next : paused() ? label.resume : label.start;
  const feedback = () => {
    const grade = score().grade;
    if (paused()) return label.paused;
    if (grade && playing()) {
      if (grade === "miss") return score().narrow ? label.narrow : label.wide;
      return label[grade];
    }
    return label.best(saved().record);
  };
  const result = () => score().lives ? label.done : label.broken;
  const reward = createMemo(() => done() ? woven(game.piece()) : undefined);
  let pointer: number | undefined;
  const pause = () => { pointer = undefined; game.pause(); };
  const press = (event: PointerEvent) => {
    if (event.button !== 0 || !event.isPrimary || pointer !== undefined) return;
    event.preventDefault();
    focus();
    pointer = event.pointerId;
    (event.currentTarget as HTMLElement).setPointerCapture(pointer);
    game.press(event.timeStamp);
  };
  const release = (event: PointerEvent) => {
    if (event.pointerId !== pointer) return;
    pointer = undefined;
    game.release(event.timeStamp);
  };
  const focus = () => root.focus({ preventScroll: true });
  const show = (art?: Artwork) => { view(art); focus(); };
  const previous = untrack(threadNotice);
  const message = createMemo(() => {
    const note = threadNotice();
    const session = note && note !== previous && sessionOf(note.id);
    if (session && session.unread && !session.archived && session.notice === note?.ticket) return session;
  });
  function back() {
    if (viewed()) view(undefined);
    else if (album()) setAlbum(false);
    else return props.onClose();
    focus();
  }
  createEffect(() => [album(), viewed()] as const, ([open, art]) => {
    const trail = [];
    if (open) trail.push(() => { setAlbum(false); focus(); });
    if (art) trail.push(() => show());
    dialogTrail(trail);
    return () => { dialogTrail([]); };
  });
  createEffect(threadNotice, note => { if (note && note !== previous) pause(); });
  createEffect(() => [asking(), zoomed(), album()] as const, open => { if (open.some(Boolean)) pause(); });
  createEffect(game.piece, run => ribbon(cloth, run));
  createEffect(still, () => game.draw());
  onSettled(() => {
    focus();
    const listeners = new AbortController();
    const { signal } = listeners;
    const outside = (event: Event) => { if (!root.contains(event.target as Node)) pause(); };
    motion.addEventListener("change", () => { pause(); setStill(!motion.matches); }, { signal });
    window.addEventListener("blur", pause, { signal });
    window.addEventListener("pagehide", pause, { signal });
    document.addEventListener("visibilitychange", () => { if (document.hidden) pause(); }, { signal });
    document.addEventListener("pointerdown", outside, { signal, capture: true });
    document.addEventListener("focusin", outside, { signal });
    return () => {
      listeners.abort();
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
    if (album() || viewed()) return;
    if (event.key.toLowerCase() === "p" && playing()) {
      event.preventDefault();
      return pause();
    }
    if (event.key !== " ") return;
    if (event.target instanceof HTMLButtonElement && !event.target.matches(".loom-main, .loom-board")) return;
    event.preventDefault();
    if (!event.repeat) game.press(event.timeStamp);
  };
  const nested = () => album() || !!viewed();
  return <section ref={root} tabindex={-1} class={{ loom: true, docked: game.saved().dock }}
    aria-label={label.title} onKeyDown={keydown}
    onKeyUp={e => { if (e.key === " ") game.release(e.timeStamp); }}>
    <header class="loom-head">
      <Show when={nested()} fallback={<Icon name="shuttle" />}>
        <IconButton icon="back" label={viewed() && album() ? label.album : label.back} onClick={back} />
      </Show>
      <h2>{viewed()?.title ?? (album() ? label.album : label.title)}</h2>
      <span class="grow" />
      <Show when={!nested()}>
        <Show when={playing()}>
          <IconButton icon="pause" label={label.pause} onClick={() => { pause(); focus(); }} />
        </Show>
        <IconButton icon={game.saved().sound ? "sound" : "muted"}
          label={game.saved().sound ? label.mute : label.sound} onClick={() => { game.sound(); focus(); }} />
        <IconButton icon="tiles" label={label.album} onClick={() => { setAlbum(true); focus(); }} />
      </Show>
      <Show when={!narrow()}>
        <span class="loom-layout">
          <IconButton icon={game.saved().dock ? "expand" : "columns"}
            label={game.saved().dock ? label.float : label.dock} onClick={() => { game.dock(); focus(); }} />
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
    <Show when={game.failed()}><small role="alert">{label.failed}</small></Show>
    <div class="loom-game" hidden={nested()}>
      <div class="loom-field">
        <div class="loom-level">
          <strong>{label.points(score().points)}</strong>
          <span>{label.count(Math.min(PICKS, game.piece().picks.length + Number(!done())), PICKS)}</span>
          <span class="loom-lives" role="img" aria-label={label.lives(score().lives)}>
            {Array.from({ length: LIVES }, (_, i) => <i class={{ empty: score().lives <= i }} />)}
          </span>
        </div>
        <button type="button" class="loom-board" aria-label={label.board} onPointerDown={press}
          onPointerUp={release} onLostPointerCapture={release} onPointerCancel={pause}>
          <canvas ref={canvas} width="1000" height="810" />
        </button>
        <canvas class="loom-ribbon" ref={cloth} width={PICKS * 12} height="28" aria-hidden="true" />
      </div>
      <div class="loom-tools">
        <Show when={reward()} fallback={<>
          <div class="loom-guide">
            <strong>{feedback()}</strong>
            <span>{playing() ? label.streak(score().streak) : touch ? label.touch : label.key}</span>
          </div>
          <p>{playing() && game.piece().picks.length ? label.combo : still() ? label.still : label.rule}</p>
        </>}>{art =>
          <button class="loom-result" aria-label={label.view} type="button" onClick={() => show(art())}>
            <FabricView art={art()} small />
            <span>
              <strong>{result()}{game.record() && label.record}</strong>
              <small>{label.stats(score().best, score().gold)}</small>
            </span>
            <Icon name="tiles" />
          </button>
        }</Show>
        <button type="button" class={{ "loom-main": true, holding: game.held() }}
          onPointerDown={press} onPointerUp={release} onLostPointerCapture={release} onPointerCancel={pause}
          onClick={e => { if (e.detail === 0) { focus(); game.press(e.timeStamp); game.release(e.timeStamp); } }}>
          {action()}
        </button>
      </div>
    </div>
    <Show when={album()}><Album runs={saved().pieces} view={show} hidden={!!viewed()} /></Show>
    <Show when={viewed()}>{art => <Textile art={art()} still={still()} />}</Show>
  </section>;
}
