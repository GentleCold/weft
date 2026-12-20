import { createEffect, createMemo, createSignal, For, onSettled, Show, untrack } from "solid-js";

import { touch } from "../lib/device";
import {
  bonds, enemies, FINAL, LIMIT, linked, pairs, rank, skills, unlocks, wave, type Build, type Skill,
} from "../lib/loom";
import { dialogTrail } from "../state/back";
import { sessionOf, threadNotice } from "../state/hub";
import { createLoom } from "../state/loom";
import { asking, narrow, revealSession, zoomed } from "../state/ui";
import { t } from "../strings";
import { painter, sprite } from "./glow";
import { Icon, IconButton, Segmented } from "./ui";
import { Album, FabricView, Textile, woven, type Artwork } from "./Weaving";
import "../styles/loom.css";

const label = t.loom;
const clock = (n: number) => Math.floor(n / 60) + ":" + String(Math.floor(n % 60)).padStart(2, "0");
const name = (k: Skill) => label.abilities[k][0];
const tabs = ["recipe", "skill", "bug"] as const;
const controls = {
  up: ["KeyW", "ArrowUp"], down: ["KeyS", "ArrowDown"], left: ["KeyA", "ArrowLeft"], right: ["KeyD", "ArrowRight"],
};
const steering = new Set(Object.values(controls).flat());

function Guide(props: { build: Build }) {
  const [tab, select] = createSignal<typeof tabs[number]>("recipe");
  let list!: HTMLDivElement;
  createEffect(tab, () => { list.scrollTop = 0; });
  return <div class="rush-book">
    <Segmented label={label.book} value={tab()} onChange={select}
      options={tabs.map(value => ({ value, label: label[value] }))} />
    <div class="rush-list" tabindex={0} ref={list}>
      <Show when={tab() === "recipe"}>
        <p>{label.bondRule}</p>
        <For each={bonds}>{key => <div class={{ unlocked: linked(props.build, key) }}>
          <strong>{label.bonds[key][0]}</strong>
          <span>{pairs[key].map(name).join(" + ")}{linked(props.build, key) && " · " + label.unlocked}</span>
          <p>{label.bonds[key][1]}</p>
        </div>}</For>
      </Show>
      <Show when={tab() === "skill"}>
        <p>{label.tricks}</p>
        <For each={skills}>{key => <div class={{ unlocked: !!props.build[key] }}>
          <strong>{name(key)}</strong><span>{rank(props.build, key)} / 3</span><p>{label.abilities[key][1]}</p>
        </div>}</For>
      </Show>
      <Show when={tab() === "bug"}>
        <For each={enemies}>{key => <div>
          <span class="rush-specimen" aria-hidden="true">{sprite(key)}</span>
          <strong>{label.bugs[key][0]}</strong><p>{label.bugs[key][1]}</p>
        </div>}</For>
      </Show>
    </div>
  </div>;
}

function Card(props: { build: Build; skill: Skill; index: number; choose: () => void }) {
  const skill = props.skill, level = rank(props.build, skill);
  const gains = unlocks(props.build, skill);
  const partners = bonds.flatMap(key => {
    const [a, b] = pairs[key];
    return a === skill ? [b] : b === skill ? [a] : [];
  });
  return <button type="button" class={{ "rush-card": true, linked: !!gains.length }}
    data-yarn={skills.indexOf(skill) % 6} onClick={props.choose}>
    <b>{props.index + 1}</b>
    <span>
      <strong>{name(skill)} <small>{level ? label.level(level + 1) : label.fresh}</small></strong>
      <span>{label.abilities[skill][1]}</span>
      <small>{gains.length ? label.unlock + " · " + gains.map(key => label.bonds[key][0]).join(" / ") :
        label.bonus + " · " + partners.map(name).join(" / ")}</small>
      <Show when={gains.length === 1}><span>{label.bonds[gains[0]][1]}</span></Show>
    </span>
  </button>;
}

export function Loom(props: { onClose: () => void }) {
  const opener = document.activeElement;
  const motion = matchMedia("(prefers-reduced-motion: no-preference)");
  const [still, setStill] = createSignal(!motion.matches);
  const [album, setAlbum] = createSignal(false);
  const [book, setBook] = createSignal(false);
  const [viewed, view] = createSignal<Artwork>();
  let root!: HTMLElement, canvas!: HTMLCanvasElement;
  const draw = painter();
  const keys = new Set<string>();
  let drag: { id: number; x: number; y: number } | undefined;
  let aim: number | undefined;
  const held = (code: string) => keys.has(code);
  const direction = () => {
    const x = +controls.right.some(held) - +controls.left.some(held);
    const y = +controls.down.some(held) - +controls.up.some(held);
    return x || y ? Math.atan2(y, x) : aim;
  };
  const reset = () => { drag = aim = undefined; keys.clear(); };
  const game = createLoom(r => draw(canvas, r, still(), !r.tick), direction, reset);
  const { saved, snapshot: run, playing, pause } = game;
  const done = () => run().done;
  const choices = () => !game.restoring() && !!run().choices.length;
  const start = () => { focus(); game.start(); };
  const focus = () => root.focus({ preventScroll: true });
  const show = (art?: Artwork) => { view(art); focus(); };
  const nested = () => book() || album() || !!viewed();
  const reward = createMemo(() => done() ? woven(run().piece()) : undefined);
  const level = () => label.level(run().level);
  const capacity = createMemo(() => run().max);
  const lives = createMemo(() => Array.from({ length: capacity() }, (_, i) => i));
  const boss = createMemo(() => {
    const target = run().boss;
    if (target) return { kind: target.kind, hp: target.hp, max: target.max };
  });
  const action = () => done() ? label.next : run().tick ? label.resume : label.start;
  const result = () => run().won ? label.won : run().hp ? label.timeUp : label.lost;
  const status = () => {
    const g = run();
    if (g.time < g.until) {
      if (g.event === "loop") return label.chain(g.chain, g.combo);
      if (g.event in label.status) return label.status[g.event as keyof typeof label.status];
    }
    return label.rush[wave(g.time)];
  };
  const move = (event: PointerEvent) => {
    if (!drag || event.pointerId !== drag.id) return;
    const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
    const distance = Math.hypot(dx, dy);
    aim = distance > 4 ? Math.atan2(dy, dx) : undefined;
    if (distance > 34 && event.pointerType !== "mouse") {
      drag.x = event.clientX - dx * 34 / distance;
      drag.y = event.clientY - dy * 34 / distance;
    }
  };
  const press = (event: PointerEvent) => {
    if (!playing() || event.button || drag || !event.isPrimary) return;
    event.preventDefault();
    focus();
    // The board hides for upgrades. Keep the capture on its persistent parent.
    root.setPointerCapture(event.pointerId);
    const rect = canvas.getBoundingClientRect();
    const mouse = event.pointerType === "mouse";
    drag = { id: event.pointerId, x: mouse ? rect.left + rect.width / 2 : event.clientX,
      y: mouse ? rect.top + rect.height / 2 : event.clientY };
    move(event);
  };
  const release = (event: PointerEvent) => { if (event.pointerId === drag?.id) drag = aim = undefined; };
  const lift = (event: PointerEvent) => {
    release(event);
    // Only the primary touch gets a browser click. Keep the other hand
    // free to tap controls while the steering pointer is captured.
    if (event.pointerType !== "touch" || event.isPrimary || !(event.target instanceof Element)) return;
    const button = event.target.closest("button");
    if (button?.contains(document.elementFromPoint(event.clientX, event.clientY))) button.click();
  };
  const previous = untrack(threadNotice);
  const message = createMemo(() => {
    const note = threadNotice();
    const session = note && note !== previous && sessionOf(note.id);
    if (session && session.unread && !session.archived && session.notice === note?.ticket) return session;
  });
  function back() {
    if (viewed()) view(undefined);
    else if (album()) setAlbum(false);
    else if (book()) setBook(false);
    else return props.onClose();
    focus();
  }
  createEffect(() => [album(), viewed(), book()] as const, ([open, art, guide]) => {
    const trail = [];
    if (open) trail.push(() => { setAlbum(false); focus(); });
    if (art) trail.push(() => show());
    if (guide) trail.push(() => { setBook(false); focus(); });
    dialogTrail(trail);
    return () => { dialogTrail([]); };
  });
  createEffect(threadNotice, note => { if (note && note !== previous) pause(); });
  createEffect(() => [asking(), zoomed(), nested()] as const, open => { if (open.some(Boolean)) pause(); });
  createEffect(still, () => game.draw());
  onSettled(() => {
    focus();
    const resize = new ResizeObserver(([{ contentRect: rect }]) => {
      if (!rect.width || !rect.height) return;
      const ratio = Math.min(2, devicePixelRatio);
      canvas.width = Math.round(rect.width * ratio);
      canvas.height = Math.round(rect.height * ratio);
      game.draw();
    });
    resize.observe(canvas);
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
      resize.disconnect();
      listeners.abort();
      if (opener instanceof HTMLElement && opener.isConnected && document.activeElement === document.body) {
        opener.focus({ preventScroll: true });
      }
    };
  });
  const choose = (i: number) => { focus(); game.choose(i); };
  const redraw = () => { focus(); game.redraw(); };
  const keydown = (event: KeyboardEvent) => {
    if (event.isComposing || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === "Escape") { event.preventDefault(); return back(); }
    if (nested() || game.restoring()) return;
    const key = event.code;
    if (playing() && steering.has(key)) {
      event.preventDefault();
      keys.add(key);
    } else if (choices() && /^Digit[123]$/.test(key)) {
      event.preventDefault();
      if (!event.repeat) choose(Number(key.at(-1)) - 1);
    } else if (choices() && key === "KeyR") {
      event.preventDefault();
      if (!event.repeat) redraw();
    } else if (key === "KeyP" || key === "Space" && !(event.target instanceof HTMLButtonElement)) {
      event.preventDefault();
      if (event.repeat || choices()) return;
      if (!playing()) start();
      else if (key === "KeyP") pause();
      else game.dash();
    }
  };
  return <section ref={root} tabindex={-1} class={{ loom: true, docked: saved().dock }}
    aria-label={label.title} onKeyDown={keydown} onKeyUp={e => keys.delete(e.code)}
    onPointerMove={move} onPointerUp={lift} onLostPointerCapture={release} onPointerCancel={release}>
    <header class="loom-head">
      <Show when={nested()} fallback={<Icon name="shuttle" />}>
        <IconButton icon="back" label={viewed() && album() ? label.album : label.back} onClick={back} />
      </Show>
      <h2>{viewed()?.title ?? (album() ? label.album : book() ? label.book : label.title)}</h2>
      <span class="grow" />
      <Show when={!nested()}>
        <Show when={playing()}>
          <IconButton icon="pause" label={label.pause} onClick={() => { pause(); focus(); }} />
        </Show>
        <button type="button" class="rush-help" onClick={() => { setBook(true); focus(); }}>{label.book}</button>
        <IconButton disabled={game.restoring()} icon={saved().sound ? "sound" : "muted"}
          label={saved().sound ? label.mute : label.sound} onClick={() => { game.sound(); focus(); }} />
        <IconButton icon="tiles" label={label.album} onClick={() => { setAlbum(true); focus(); }} />
      </Show>
      <Show when={!narrow()}>
        <span class="loom-layout">
          <IconButton disabled={game.restoring()} icon={saved().dock ? "expand" : "columns"}
            label={saved().dock ? label.float : label.dock} onClick={() => { game.dock(); focus(); }} />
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
    <Show when={book()}><Guide build={run().build} /></Show>
    <div class="loom-game" hidden={nested()}>
      <div class="rush-stage" hidden={choices() || game.restoring()}>
        <canvas ref={canvas} class="loom-board" aria-label={label.board} onPointerDown={press} />
        <Show when={run().tick || playing()}>
          <div class="rush-hud">
            <span>{level()}</span><strong>{clock(run().time)}</strong><span>{label.kills(run().kills)}</span>
            <progress value={run().xp} max={run().goal} aria-label={level()} />
          </div>
          <Show when={boss()}>{target => <div class="rush-boss">
            {label.bugs[target().kind][0]}
            <progress value={target().hp} max={target().max} aria-label={label.bugs[target().kind][0]} />
          </div>}</Show>
          <div class="rush-hp" aria-label={label.lives(run().hp)}>
            <For each={lives()}>{i => <i class={{ lost: i >= run().hp }} />}</For>
            <Show when={run().rank("shield") && !run().shield}><span>{label.shield}</span></Show>
          </div>
        </Show>
      </div>
      <Show when={game.restoring()}><p role="status">{label.restoring}</p></Show>
      <Show when={choices()} fallback={
        <div class="loom-tools" hidden={game.restoring()}>
          <Show when={playing()} fallback={<>
            <Show when={reward()} fallback={
              <div class="rush-guide">
                <strong>{run().tick ? label.paused : label.intro}</strong>
                <p>{run().tick ? label.hint : label.rule}</p>
                <small>{touch ? label.touch : label.key}</small>
              </div>
            }>{art => <button class="loom-result" aria-label={label.view} type="button" onClick={() => show(art())}>
              <FabricView art={art()} small />
              <span>
                <strong>{result()}{game.record() && label.record}</strong>
                <small>{label.points(run().points)} · {label.results(run().kills, run().loops)}</small>
              </span>
              <Icon name="tiles" />
            </button>}</Show>
            <Show when={run().tick} fallback={
              <small>{saved().record ? label.best(saved().record) : label.goal}</small>
            }>
              <div class="rush-build" aria-label={label.build}>
                <For each={skills.filter(k => run().rank(k))}>{k =>
                  <span data-yarn={skills.indexOf(k) % 6}>{name(k)} {run().rank(k)}</span>
                }</For>
                <For each={[...run().active]}>{b => <strong>{label.bonds[b][0]}</strong>}</For>
              </div>
            </Show>
            <button type="button" class="loom-main" onClick={start}>{action()}</button>
          </>}>
            <div class="rush-controls">
              <span><strong>{status()}</strong>
                <small>{run().time >= FINAL ? label.countdown + " " + clock(LIMIT - run().time) :
                  label.loops(run().loops) + " · " + label.points(run().points)}</small>
              </span>
              <button class="loom-main" type="button" disabled={run().dash > 0}
                onClick={() => { game.dash(); focus(); }}>
                {label.dash}{run().dash > 0 && " " + run().dash.toFixed(1)}
              </button>
            </div>
          </Show>
        </div>
      }>
        <div class="rush-offer">
          <div><strong>{label.choose}</strong><span>{level()}</span></div>
          <For each={run().choices} keyed={skill => skill}>{(skill, i) =>
            <Card skill={skill()} index={i()} build={run().build} choose={() => choose(i())} />
          }</For>
          <button type="button" class="rush-redraw" disabled={!run().rerolls}
            onClick={redraw}>{label.redraw(run().rerolls)}</button>
        </div>
      </Show>
    </div>
    <Show when={album()}><Album runs={saved().pieces} view={show} hidden={!!viewed()} /></Show>
    <Show when={viewed()}>{art => <Textile art={art()} still={still()} />}</Show>
  </section>;
}
