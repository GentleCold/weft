import { createEffect, createMemo, createSignal, For, onSettled, Show, untrack } from "solid-js";

import { touch } from "../lib/device";
import {
  arms, bosses, insects, shrines, species, terrain, variant, variants, type Kind, type Realm, type Route, type Shrine,
} from "../lib/expedition";
import { bondGlyphs, loomGlyphs } from "../lib/icons";
import {
  bonds, empowered, HZ, linked, pairs, rank, rare, skills, unlocks, weapon, weapons, type Bond, type Build, type Skill,
} from "../lib/loom";
import { isPaper } from "../lib/paper";
import type { GameSlot } from "../proto";
import { detail as topLayer, dialogTrail } from "../state/back";
import { chooseGame, createBoxes, createSheet } from "../state/boxes";
import { createGameSync } from "../state/games";
import { sessionOf, threadNotice } from "../state/hub";
import { createLoom } from "../state/loom";
import { asking, beforeGameClose, confirm, narrow, revealSession, zoomed } from "../state/ui";
import { t } from "../strings";
import { Boxes, TableInvite } from "./Boxes";
import { PaperGame } from "./Paper";
import { Select } from "./pick";
import { painter, sprite } from "./glow";
import { Icon, IconButton, Menu, Segmented, type MenuItem } from "./ui";
import { Album, FabricView, Textile, woven, type Artwork } from "./Weaving";
import "../styles/loom.css";

const label = t.loom;
const titles = { rush: label.title, boxes: t.boxes.title, soccer: t.paper.soccer, sprouts: t.paper.sprouts };
const games = (["rush", "boxes", "soccer", "sprouts"] as const).map(value => ({
  value, label: titles[value],
  icon: value === "rush" ? "shuttle" as const : value === "boxes" ? "warp" as const : value,
}));
const clock = (n: number) => Math.floor(n / 60) + ":" + String(Math.floor(n % 60)).padStart(2, "0");
function detail(skill: Skill) {
  const spec = weapon(skill);
  if (!spec) return label.abilities[skill as keyof typeof label.abilities];
  const [title, action] = label.forms[spec.form];
  const [prefix, effect] = label.dyes[spec.dye];
  return [prefix + title, action + " · " + effect];
}
const name = (skill: Skill) => detail(skill)[0];
const tabs = ["weapons", "skill", "recipe", "bug", "map"] as const;
const controls = {
  up: ["KeyW", "ArrowUp"], down: ["KeyS", "ArrowDown"], left: ["KeyA", "ArrowLeft"], right: ["KeyD", "ArrowRight"],
};
const steering = new Set(Object.values(controls).flat());
const yarn = (s: Skill) => skills.indexOf(s) % 6;
const actName = (act: number) => act < 3 ? [label.first, label.second, label.third][act] : label.endless(act - 2);
const scene = (realm: Realm, seed: number, act: number) => label.scenes[realm][terrain(seed, act)];

function Recipe(props: { bond: Bond }) {
  return <svg class="rush-symbol" viewBox="0 0 20 20" stroke="currentColor" aria-hidden="true"
    fill="none" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round">
    <path d={bondGlyphs[props.bond]} />
  </svg>;
}

function Badge(props: { item: Skill | Shrine }) {
  const spec = weapon(props.item as Skill);
  const key = spec?.form ?? props.item as keyof typeof loomGlyphs;
  return <svg class="rush-symbol" viewBox={spec ? "-1 -1 24 24" : "0 0 20 20"} stroke="currentColor" aria-hidden="true"
    fill="none" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
    <path d={loomGlyphs[key]} />
    <Show when={spec}>{sigil => <g transform="translate(11 11) scale(.57)">
      <circle cx="10" cy="10" r="11.5" fill="currentColor" stroke="#fffdf5" stroke-width="2" />
      <path d={loomGlyphs[sigil().dye]} stroke="#fffdf5" stroke-width="2.6" />
    </g>}</Show>
  </svg>;
}

function Foe(props: { kind: Kind }) {
  const key = props.kind;
  const local = variant(key);
  const [title, tactic] = label.bugs[species(key)];
  const extra = local && label.traits[local.trait];
  return <div class="rush-foe">
    <span class="rush-specimen" aria-hidden="true">{sprite(key)}</span>
    <strong>{(extra?.[0] ?? "") + title}</strong>
    <Show when={local}><span>{local && label.regions[local.realm]}</span></Show>
    <p>{tactic}{extra && " · " + extra[1]}</p>
  </div>;
}

function Guide(props: { build: Build; realm: Realm }) {
  const [tab, select] = createSignal<typeof tabs[number]>("weapons");
  const collection = () => skills.filter(k => weapons.has(k) === (tab() === "weapons"))
    .sort((a, b) => +rare(b) - +rare(a));
  const groups = ["bosses", "common", "local"] as const;
  const [group, filter] = createSignal<typeof groups[number]>("bosses");
  const listOfBugs = () => group() === "common" ? [...insects] : group() === "bosses" ? bosses :
    variants.filter(v => v.realm === props.realm).concat(variants.filter(v => v.realm !== props.realm)).map(v => v.key);
  let list!: HTMLDivElement;
  createEffect(() => [tab(), group()], () => { list.scrollTop = 0; });
  return <div class="rush-book">
    <Segmented label={label.book} value={tab()} onChange={select}
      options={tabs.map(value => ({ value, label: label[value] }))} />
    <Show when={tab() === "bug"}>
      <Segmented label={label.bug} value={group()} onChange={filter}
        options={groups.map(value => ({ value, label: label[value] }))} />
    </Show>
    <div class="rush-list" tabindex={0} ref={list}>
      <Show when={tab() === "recipe"}>
        <p>{label.bondRule}</p>
        <For each={bonds}>{key => <div class={{ unlocked: linked(props.build, key) }}>
          <Recipe bond={key} /><strong>{label.bonds[key][0]}</strong>
          <span>{pairs[key].map(name).join(" + ")}{linked(props.build, key) && " · " + label.unlocked}</span>
          <p>{label.bonds[key][1]}</p>
        </div>}</For>
      </Show>
      <Show when={tab() === "skill" || tab() === "weapons"}>
        <p>{tab() === "skill" ? label.tricks : label.equipment}</p>
        <Show when={tab() === "skill"}>
          <p><strong>{label.atlas}</strong></p><p>{label.shapes}</p><p>{label.capture}</p><p>{label.counters}</p>
        </Show>
        <For each={collection()}>{key =>
          <div data-yarn={yarn(key)} class={{ unlocked: !!props.build[key] }}>
            <Badge item={key} />
            <strong>{name(key)}</strong><span>{rare(key) ? label.relic : rank(props.build, key) + " / 3"}</span>
            <Show when={weapon(key)}>{spec =>
              <span>{empowered(props.build, key) ? label.attuned : "+ " + name(spec().catalyst)}</span>
            }</Show>
            <p>{detail(key)[1]}</p>
          </div>
        }</For>
      </Show>
      <Show when={tab() === "bug"}>
        <For each={listOfBugs()} keyed={k => k}>{key => <Foe kind={key()} />}</For>
      </Show>
      <Show when={tab() === "map"}>
        <p>{label.chapters}</p><p>{label.breakRule}</p><p>{label.encounters}</p>
        <For each={Object.entries(label.grounds)}>{([realm, rule]) =>
          <p><strong>{label.regions[realm as Realm]}</strong> · {rule}</p>
        }</For>
        <p>{label.road}</p><p>{label.network}</p>
        <p>{label.restGift}</p><p>{label.challenge}</p><p>{label.growth}</p><p>{label.pilot}</p>
        <For each={shrines}>{key => <div>
          <Badge item={key} /><strong>{label.buildings[key][0]}</strong><p>{label.buildings[key][1]}</p>
        </div>}</For>
      </Show>
    </div>
  </div>;
}

function Card(props: { build: Build; skill: Skill; index: number; choose: () => void }) {
  const skill = props.skill, level = rank(props.build, skill);
  const next = { ...props.build, [skill]: level + 1 };
  const recipes = unlocks(props.build, skill);
  const gains = recipes.map(key => label.bonds[key]);
  for (const key of arms) {
    if (!empowered(props.build, key) && empowered(next, key)) gains.push([name(key) + label.attuned, label.boost]);
  }
  const spec = weapon(skill);
  const partners = spec ? [spec.catalyst] : bonds.flatMap(key => {
    const [a, b] = pairs[key];
    return a === skill ? [b] : b === skill ? [a] : [];
  });
  return <button type="button" class={{ "rush-card": true, linked: !!gains.length, rare: rare(skill) }}
    data-yarn={yarn(skill)} onClick={props.choose}>
    <b><Badge item={skill} /></b>
    <span>
      <strong>{name(skill)} <small>
        {rare(skill) ? label.relic : level ? label.level(level + 1) : label.fresh}
      </small></strong>
      <span>{detail(skill)[1]}</span>
      <Show when={!rare(skill)}>
        <small>
          <For each={recipes}>{key => <Recipe bond={key} />}</For>
          {gains.length ? label.unlock + " · " + gains.map(gain => gain[0]).join(" / ") :
            label.bonus + " · " + partners.map(name).join(" / ")}
        </small>
      </Show>
      <Show when={gains.length === 1}><span>{gains[0][1]}</span></Show>
    </span>
    <kbd>{props.index + 1}</kbd>
  </button>;
}

function Fork(props: { paths: Route[]; act: number; seed: number; choose: (index: number) => void }) {
  return <div class="rush-fork">
    <div>
      <strong>{props.act === 2 ? label.keep : props.act > 2 ? label.continue : label.depart}</strong>
      <span>{actName(props.act + 1)}</span>
    </div>
    <For each={props.paths}>{(path, i) =>
      <button type="button" class="rush-route" data-risk={String(path.peril)} onClick={() => props.choose(i())}>
        <span class="rush-specimen" aria-hidden="true">{sprite(path.ruler)}</span>
        <span>
          <strong>{scene(path.realm, props.seed, props.act + 1)} · {path.peril ? label.risk : label.calm}</strong>
          <span>{label.bugs[path.ruler][0]} · {label.buildings[path.shrine][0]}</span>
          <span>{label.grounds[path.realm]}</span>
          <small>{path.peril ? label.riskGift : label.calmGift}</small>
        </span>
        <kbd>{i() + 1}</kbd>
      </button>
    }</For>
  </div>;
}

export function Loom(props: { onClose: () => void }) {
  const opener = document.activeElement;
  const previous = untrack(threadNotice);
  onSettled(() => () => queueMicrotask(() => {
    if (opener instanceof HTMLElement && opener.isConnected && document.activeElement === document.body) {
      opener.focus({ preventScroll: true });
    }
  }));
  const sync = createGameSync();
  const [version, setVersion] = createSignal(1);
  const [full, setFull] = createSignal(false);
  return <Show when={version()} keyed>{_version =>
    <GameWindow sync={sync} previous={previous} onClose={props.onClose} restored={() => setVersion(n => n + 1)}
      full={full()} toggle={() => setFull(v => !v)} />
  }</Show>;
}

function GameWindow(props: {
  previous: ReturnType<typeof threadNotice>;
  sync: ReturnType<typeof createGameSync>; onClose: () => void; restored: () => void; full: boolean; toggle: () => void;
}) {
  const sync = props.sync;
  const [atTable, setTable] = createSignal(false);
  const motion = matchMedia("(prefers-reduced-motion: no-preference)");
  const [still, setStill] = createSignal(!motion.matches);
  const { slot, switchTo, selectionFailed } = chooseGame();
  const boxes = () => slot() === "boxes", rushMode = () => slot() === "rush";
  const match = createBoxes(sync.saveBoard("boxes"));
  const boards = {
    boxes: match, soccer: createSheet("soccer", sync.saveBoard("soccer")),
    sprouts: createSheet("sprouts", sync.saveBoard("sprouts")),
  };
  const boardKeys = ["boxes", "soccer", "sprouts"] as const;
  const [drawing, setDrawing] = createSignal<() => void>();
  const [liveDrawing, setLiveDrawing] = createSignal<() => void>();
  const unfinished = () => !!(drawing() || liveDrawing());
  const activeLine = () => slot() === "sprouts" && !setup() && (atTable() ? liveDrawing() : drawing());
  const unsaved = () => unfinished() || boardKeys.some(k => boards[k].unsaved());
  const visitedTable = createMemo<boolean>((visited = false) => !!sync.seat() && (visited || boxes() && atTable()));
  const visitedBoard = createMemo<boolean>((visited = false) => visited || boxes());
  const [setup, configure] = createSignal(false);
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
  const game = createLoom(
    (r, mix) => draw(canvas, r, still(), !r.tick, mix), direction, reset, () => !still(), sync.saveRush, sync.trackResume,
  );
  const { saved, snapshot: run, playing, pause } = game;
  const done = () => run().done;
  const choices = () => !game.replay() && !game.restoring() && run().choosing;
  const start = () => { focus(); game.start(); };
  const focus = () => root.focus({ preventScroll: true });
  const actions: MenuItem[] = [
    { label: label.book, icon: "fieldGuide", onSelect: () => { setBook(true); focus(); } },
    { label: label.album, icon: "tiles", onSelect: () => { setAlbum(true); focus(); } },
    {
      get label() { return saved().sound ? label.mute : label.sound; },
      get icon() { return saved().sound ? "sound" : "muted"; },
      get disabled() { return game.restoring(); },
      onSelect: () => { game.sound(); focus(); },
    },
  ];
  const show = (art?: Artwork) => { view(art); focus(); };
  const nested = () => book() || album() || !!viewed() || setup() || atTable();
  const enter = () => { configure(false); setTable(true); focus(); };
  const tableError = () => !rushMode() && sync.actionFailed();
  const recovery = () => rushMode() && sync.recovery();
  const issue = () => sync.conflicts()[slot()];
  const resolve = async (keep: boolean) => {
    const key = slot(), current = issue();
    if (!current) return;
    if (keep && current.invalid && !await confirm(t.gameSync.replace, t.gameSync.repair)) return;
    if (!root.isConnected || key !== slot() || current !== issue()) return;
    focus();
    sync.resolve(key, keep);
  };
  const reloadable = (key: keyof typeof boards) => !boards[key].unsaved() && !boards[key].conflict() &&
    (key !== slot() || !setup()) && (key !== "sprouts" || !drawing());
  const ready = (key: GameSlot) => key !== "rush"
    ? reloadable(key) && !boards[key].failed()
    : !playing() && !game.replay() && !game.restoring() && !game.unsaved() && !game.failed() && !game.conflict() &&
      !album() && !viewed() && !book();
  let conflictBar!: HTMLDivElement, keepProgress!: HTMLButtonElement;
  createEffect(() => [
    !!sync.online(slot()) && !nested() && !recovery() && !sync.waiting(slot()) && !!issue() && ready(slot()),
    !!issue()?.local,
  ], ([show, keep]) => {
    const active = document.activeElement;
    if (!show && conflictBar.contains(active) || !keep && active === keepProgress) focus();
    conflictBar.hidden = !show;
    keepProgress.hidden = !keep;
  });
  sync.connect({
    ready,
    revision: key => key === "rush" ? game.revision() : boards[key].revision(),
    apply(key, raw, resumed) {
      const inside = root.contains(document.activeElement);
      if (key === "rush") game.replace(raw, resumed);
      else boards[key].reload();
      if (inside) requestAnimationFrame(() => {
        if (root.isConnected && document.activeElement === document.body) focus();
      });
    },
  });
  let depth = 0, fullDepth = 0;
  const toggleFull = () => {
    fullDepth = depth;
    props.toggle();
    focus();
  };
  const reward = createMemo(() => done() ? woven(run().piece()) : undefined);
  const level = () => run().mastery ? label.mastery(run().mastery) : label.level(run().level);
  const challenge = () => game.daily() !== undefined;
  const best = () => challenge() ? saved().daily?.day === game.daily() ? saved().daily : undefined : saved().best;
  const shielded = () => run().grace > run().time || run().rank("shield") && !run().shield;
  const current = () => {
    const event = run().incident;
    if (!event) return;
    const goal = event.kind === "rescue" ? 2 : event.kind === "rain" ? 3 : 0;
    return label.events[event.kind] + (goal ? " " + Math.min(goal, event.progress) + "/" + goal : "");
  };
  const hint = () => {
    const g = run();
    if (g.cores.length) return label.crack;
    if (g.beam) return label.cut;
    if (g.boss) return label.bugs[species(g.boss.kind)][1] + " · " + label.core;
    return label.grounds[g.route.realm];
  };
  const countdown = () => run().rage ? label.enraged :
    label.patience + " " + clock(Math.ceil((run().deadlineTick - run().tick) / HZ));
  const replayControls = () => <div class="rush-actions">
    <Show when={!playing()}><button type="button" class="loom-main" onClick={start}>{label.resume}</button></Show>
    <button type="button" class="rush-redraw" onClick={() => { game.faster(); focus(); }}>
      {game.fast() ? label.normal : label.fast}
    </button>
    <button type="button" class="rush-redraw" onClick={() => { game.watch(); focus(); }}>{label.exit}</button>
  </div>;
  const capacity = createMemo(() => run().max);
  const lives = createMemo(() => Array.from({ length: capacity() }, (_, i) => i));
  const impact = () => {
    const { impact, time } = run();
    if (impact && time - impact.time < .34) return impact.blocked ? "block" : "hurt";
  };
  const boss = createMemo(() => {
    const target = run().boss;
    if (!target) return;
    const rivals = run().bugs.filter(b => b.elite);
    const name = rivals.length > 1 ? label.twins : label.bugs[species(target.kind)][0];
    return { name, hp: rivals.reduce((n, b) => n + b.hp, 0), max: rivals.reduce((n, b) => n + b.max, 0) };
  });
  const action = () => done() ? label.next : run().tick ? label.resume : label.start;
  const toggle = () => { focus(); game.toggle(); };
  const Auto = () => <button type="button" class={{ "rush-auto": true, active: game.automatic() }}
    aria-keyshortcuts="F" aria-label={game.automatic() ? label.manual : label.playAuto} onClick={toggle}>
    <Icon name={game.automatic() ? "takeOver" : "autoplay"} />
    {game.automatic() ? label.manual : playing() ? label.auto : label.playAuto}
  </button>;
  const result = () => run().won ? label.won : label.lost;
  const status = () => {
    const g = run();
    if (g.time < g.until) {
      if (g.event === "boss") return label.bugs[g.route.ruler][0];
      if (shrines.includes(g.event as Shrine)) return label.active(label.buildings[g.event as Shrine][0]);
      if (g.event in label.status) return label.status[g.event as keyof typeof label.status];
    }
    if (g.cores.length) return label.cocoon(g.cores.length);
    if (g.boss) return label.core;
    if (g.chain > 1) return label.chainCount(g.chain, g.combo);
    if (g.grazes) return label.graze(g.grazes);
    return actName(g.act) + " · " + scene(g.route.realm, g.seed, g.act);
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
    if (!playing() || game.replay() || event.button || drag || !event.isPrimary) return;
    event.preventDefault();
    focus();
    game.manual();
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
    if (!rushMode() || nested() || event.pointerType !== "touch" || event.isPrimary ||
        !(event.target instanceof Element)) return;
    const button = event.target.closest("button");
    if (button?.contains(document.elementFromPoint(event.clientX, event.clientY))) button.click();
  };
  const message = createMemo(() => {
    const note = threadNotice();
    const session = note && note !== props.previous && sessionOf(note.id);
    if (session && session.unread && !session.archived && session.notice === note?.ticket) return session;
  });
  let closing = false;
  onSettled(() => beforeGameClose(async () => {
    if (closing) return false;
    closing = true;
    try {
      const ready = game.prepareClose(), rush = game.settled(), writes = boardKeys.map(k => boards[k].settled());
      const unchanged = () => root.isConnected && !playing() && rush === game.settled() &&
        boardKeys.every((k, i) => boards[k].settled() === writes[i]);
      const [saved] = await Promise.all([ready, ...writes]);
      if (!unchanged() || asking()) return false;
      if (saved && !unsaved()) return true;
      if (!await confirm(label.unsavedClose, label.discard) || !unchanged()) return false;
      game.discard();
      return true;
    } finally { closing = false; }
  }));
  function back() {
    if (atTable()) setTable(false);
    else if (setup()) configure(false);
    else if (viewed()) view(undefined);
    else if (album()) setAlbum(false);
    else if (book()) setBook(false);
    else if (props.full) props.toggle();
    else return props.onClose();
    focus();
  }
  createEffect(() => [album(), viewed(), book(), setup(), props.full, atTable(), activeLine()] as const,
    ([open, art, guide, settings, full, layer, cancel]) => {
      const trail = [];
      if (layer) trail.push(back);
      if (open) trail.push(() => { setAlbum(false); focus(); });
      if (art) trail.push(() => show());
      if (guide) trail.push(() => { setBook(false); focus(); });
      if (settings) trail.push(back);
      // Escape and system Back undo full view where it was entered, including at a live table.
      depth = trail.length;
      fullDepth = Math.min(fullDepth, depth);
      if (full) trail.splice(fullDepth, 0, () => { props.toggle(); focus(); });
      if (cancel) trail.push(cancel);
      dialogTrail(trail);
      return () => { dialogTrail([]); };
  });
  createEffect(() => {
    const key = slot();
    if (atTable()) return isPaper(key) ? !sync.seat(sync.paperTable(key) ?? null) : !sync.seat();
    return !nested() && (key === "rush" ? game.conflict() : boards[key].conflict());
  }, replaced => {
    if (!replaced) return;
    // Removing the board also removes its focused edge. Keep Escape in the game.
    const frame = requestAnimationFrame(() => { if (document.activeElement === document.body) focus(); });
    return () => cancelAnimationFrame(frame);
  });
  createEffect(threadNotice, note => { if (!untrack(() => props.full) && note && note !== props.previous) pause(); });
  createEffect(() => [asking(), zoomed(), nested(), game.conflict()] as const, open => {
    if (open.some(Boolean)) pause();
  });
  createEffect(still, () => untrack(game.draw));
  onSettled(() => {
    focus();
    const resize = new ResizeObserver(([{ contentRect: rect }]) => {
      if (!rect.width || !rect.height) return;
      const ratio = Math.min(2, devicePixelRatio, Math.sqrt(2_500_000 / (rect.width * rect.height)));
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
    window.addEventListener("pagehide", game.pagehide, { signal });
    document.addEventListener("visibilitychange", () => { if (document.hidden) game.pagehide(); }, { signal });
    document.addEventListener("pointerdown", outside, { signal, capture: true });
    document.addEventListener("focusin", outside, { signal });
    return () => {
      resize.disconnect();
      listeners.abort();
    };
  });
  const choose = (i: number) => { focus(); game.choose(i); };
  const redraw = () => { focus(); game.redraw(); };
  const keydown = (event: KeyboardEvent) => {
    if (event.isComposing || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === "Escape") {
      event.preventDefault();
      if (!event.repeat) (topLayer() ?? back)();
      return;
    }
    if (!rushMode() || nested() || game.restoring() || game.conflict() ||
        event.target instanceof Element && event.target.closest(".select.open")) return;
    const key = event.code;
    if (game.replay() && key !== "KeyP" && key !== "Space") return;
    if (playing() && steering.has(key)) {
      event.preventDefault();
      if (game.automatic() && event.repeat) return;
      game.manual();
      keys.add(key);
    } else if (key === "KeyF") {
      event.preventDefault();
      if (!event.repeat) toggle();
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
      else if (key === "KeyP" || game.replay()) pause();
      else game.dash();
    }
  };
  return <section ref={root} tabindex={-1}
    class={{ loom: true, immersive: props.full }}
    aria-label={atTable() ? t.gameSync.table : titles[slot()]}
    onKeyDown={keydown} onKeyUp={e => keys.delete(e.code)}
    onPointerMove={move} onPointerUp={lift} onLostPointerCapture={release} onPointerCancel={release}>
    <header class="loom-head">
      <Show when={nested()} fallback={
        <Select small label={label.games} value={slot()} options={games} onOpen={pause} onChange={key => {
          if (key !== "rush" && reloadable(key)) boards[key].reload();
          switchTo(key);
        }} />
      }>
        <IconButton icon="back" label={setup() || atTable() ? t.boxes.back :
          viewed() && album() ? label.album : label.back} onClick={back} />
        <h2>{atTable() ? t.gameSync.table :
          viewed()?.title ?? (album() ? label.album : book() ? label.book : t.boxes.setup)}</h2>
      </Show>
      <span class="grow" />
      <Show when={!nested() && rushMode() && !game.conflict()}>
        <Show when={playing()}>
          <IconButton icon="pause" label={label.pause} onClick={() => { pause(); focus(); }} />
        </Show>
        <Menu label={label.more} items={actions} />
      </Show>
      <Show when={!narrow() || props.full}>
        <IconButton icon={props.full ? "shrink" : "expand"} label={props.full ? label.restore : label.fullscreen}
          onClick={toggleFull} />
      </Show>
      <IconButton icon="close" label={t.common.close} onClick={props.onClose} />
    </header>
    <Show when={!props.full && message()}>{session =>
      <button class="loom-notice" type="button" onClick={() => revealSession(session().id)}>
        <span role="status">{session().question_seq !== undefined || session().state === "needs_input" ?
          label.pending : t.settings.noticeState[session().state]}</span>
        <bdi>{session().title}</bdi><strong>{label.read}</strong>
      </button>
    }</Show>
    <Show when={selectionFailed()}><small role="alert">{label.selectionFailed}</small></Show>
    <Show when={game.failed()}><small role="alert">{label.failed(label.title)}</small></Show>
    <For each={boardKeys}>{key => {
      const board = boards[key];
      return <Show when={board.failed() || board.conflict() && slot() !== key}>
        <small role="alert">
          {board.failed() === "read" ? t.boxes.unreadable(titles[key]) : label.failed(titles[key])}
          <Show when={board.failed() === "read" && reloadable(key)}>
            <button class="link" type="button" onClick={() => { focus(); board.reload(); }}>{t.boxes.reload}</button>
          </Show>
          <Show when={board.failed() === "save" && !board.conflict()}>
            <button class="link" type="button" onClick={() => { board.retry(); focus(); }}>{t.boxes.retry}</button>
          </Show>
        </small>
      </Show>;
    }}</For>
    <Show when={book()}><Guide build={run().build} realm={run().route.realm} /></Show>
    <Show when={!sync.online(slot())} fallback={
      <Show when={tableError() || sync.saveFailed(slot())}>
        <small class="game-alert" role="alert">
          {tableError() ? t.gameSync.unconfirmed : t.gameSync.failed}
          <button class="link" type="button" onClick={() => { focus(); sync.refresh(); }}>
            {tableError() ? t.gameSync.refresh : t.gameSync.retry}
          </button>
        </small>
      </Show>
    }>
      <small class="game-alert" role="status">{sync.upgrade(slot()) ? t.gameSync.upgrade : t.gameSync.offline}</small>
    </Show>
    <Show when={!nested() && rushMode() && unfinished() && (game.conflict() || recovery() && ready("rush"))}>
      <small role="status">{t.paper.unfinishedLine}</small>
    </Show>
    <Show when={!nested() && recovery() && ready("rush")}>
      <small class="game-alert" role="alert">
        {t.gameSync.recovery}
        <button class="link" type="button" disabled={unsaved()} onClick={() => {
          if (ready("rush") && !unsaved()) game.reload(props.restored);
        }}>{t.gameSync.restore}</button>
      </small>
    </Show>
    <Show when={sync.online(slot()) && !nested() && !recovery() && sync.waiting(slot())}>
      <small class="game-alert" role="status">{t.gameSync.awaiting}</small>
    </Show>
    <div class="game-conflict" role="alert" ref={conflictBar} hidden>
      <span>{issue()?.invalid ? issue()?.local ? t.gameSync.invalid : t.gameSync.noCopy
        : t.gameSync.conflict(titles[slot()])}</span>
      <button type="button" ref={keepProgress} disabled={sync.resolving(slot())} onClick={() => resolve(true)}>
        {issue()?.invalid ? t.gameSync.repair : t.gameSync.keep}
      </button>
      <button type="button" disabled={sync.resolving(slot())} onClick={() => resolve(false)}>
        {issue()?.invalid ? t.gameSync.retry : t.gameSync.load}
      </button>
    </div>
    <For each={["soccer", "sprouts"] as const}>{key =>
      <For each={["solo", "live"] as const}>{mode => {
        const live = mode === "live";
        const active = () => slot() === key && live === atTable();
        // A line belongs to one position. Keep each unfinished board mounted independently.
        const pending = live ? liveDrawing : drawing, setPending = live ? setLiveDrawing : setDrawing;
        return <Show when={active() || key === "sprouts" && !!pending()}>
          <PaperGame slot={key} sheet={boards[key]} sync={sync} live={live} away={!active()}
            setup={active() && setup()} enter={enter} back={back} configure={() => { configure(true); focus(); }}
            focus={focus} pending={key === "sprouts" && !!pending()}
            drawing={cancel => { if (key === "sprouts") setPending(() => cancel); }} />
        </Show>;
      }}</For>
    }</For>
    <Show when={boxes() && atTable() && !sync.seat()}>
      <div class="boxes-setup">
        <p role="status">{t.gameSync.closed}</p>
        <button type="button" class="loom-main" onClick={back}>{t.boxes.back}</button>
      </div>
    </Show>
    <Show when={visitedTable()}>
      <Boxes live sync={sync} match={match} setup={false} away={!boxes() || !atTable()} enter={enter} focus={focus}
        configure={() => { if (boxes() && atTable()) back(); }} />
    </Show>
    <Show when={visitedBoard()}>
      <TableInvite sync={sync} focus={focus} enter={enter}
        away={!boxes() || atTable() || setup() && !match.conflict()} />
      <Show when={!match.conflict()} fallback={
        <div class="boxes-setup" hidden={!boxes() || atTable()}>
          <p role="alert">{t.boxes.conflict}</p>
          <button type="button" class="loom-main" onClick={() => { match.reload(); configure(false); focus(); }}>
            {t.boxes.reload}
          </button>
        </div>
      }>
        <Boxes sync={sync} enter={enter} focus={focus} match={match} setup={boxes() && setup()}
          away={!boxes() || atTable()} configure={v => { configure(v); focus(); }} />
      </Show>
    </Show>
    <Show when={game.conflict() && rushMode() && !nested()}>
      <div class="boxes-setup">
        <p role="alert">
          {game.badRecovery() ? label.badRecovery : game.alternative() ? label.chooseWindow : label.conflict}
        </p>
        <Show when={game.alternative()}>
          <button type="button" class="loom-main" onClick={() => { focus(); game.keep(); }}>{label.keepWindow}</button>
        </Show>
        <button type="button" class={game.alternative() ? "link" : "loom-main"} disabled={unsaved()}
          onClick={() => game.reload(props.restored)}>
          {label.reload}
        </button>
      </div>
    </Show>
    <div class="loom-game" hidden={nested() || !rushMode() || game.conflict()}>
      <div class="rush-stage" hidden={choices() || game.restoring()}>
        <canvas ref={canvas} class="loom-board" aria-label={label.board} onPointerDown={press} />
        <Show when={run().tick || playing()}>
          <div class="rush-hud">
            <span>{level()}</span><strong>{clock(run().time)}</strong><span>{label.kills(run().kills)}</span>
            <progress value={run().xp} max={run().goal} aria-label={level()} />
          </div>
          <Show when={boss()}>{target => <div class="rush-boss">
            {target().name}
            <progress value={target().hp} max={target().max} aria-label={target().name} />
          </div>}</Show>
          <Show when={current()}>{incident => <div class="rush-event">
            {incident()}
            <span>{Math.ceil((run().incident?.until ?? run().time) - run().time)}s</span>
          </div>}</Show>
          <Show when={game.picked()} keyed>{pick =>
            <Show when={run().time < pick.until}>
              <div class="rush-picked">
                <Badge item={pick.skill} />{name(pick.skill)} {rare(pick.skill) ? label.relic : run().rank(pick.skill)}
              </div>
            </Show>
          }</Show>
          <div class="rush-sites" aria-label={label.site}>
            <For each={run().buildings}>{site =>
              <span class={{ lit: run().buildings.some(b => b === site && b.lit) }}
                title={label.buildings[site.kind][0]}>
                <Badge item={site.kind} />
              </span>
            }</For>
          </div>
          <div class="rush-hp" data-impact={impact()} aria-label={label.lives(run().hp)}>
            <For each={lives()}>{i => <i class={{ lost: i >= run().hp }} />}</For>
            <Show when={shielded()}><span>{label.shield}</span></Show>
          </div>
        </Show>
        <Show when={!run().tick && !playing()}>
          <div class="rush-prologue">{actName(run().act)} · {scene(run().route.realm, run().seed, run().act)}</div>
        </Show>
      </div>
      <Show when={game.restoring()}><p role="status">{label.restoring}</p></Show>
      <Show when={choices()} fallback={
        <div class="loom-tools" hidden={game.restoring()}>
          <Show when={!game.replay()} fallback={<>
            <small>{label.watching} · {status()}</small>
            {replayControls()}
          </>}>
            <Show when={playing()} fallback={<>
              <Show when={reward()} fallback={
                <div class="rush-guide">
                  <Show when={run().tick}><strong>{label.paused}</strong></Show>
                  <p>{run().tick ? hint() : label.rule}</p>
                  <small>{touch ? label.touch : label.key}</small>
                </div>
              }>{art => <button class="loom-result" aria-label={label.view} type="button" onClick={() => show(art())}>
                <FabricView art={art()} small />
                <span>
                  <strong>{result()}{game.record() && label.record}</strong>
                  <small>{label.points(run().points)} · {actName(run().act)}</small>
                  <small>{label.results(run().kills, run().loops)}</small>
                </span>
                <Icon name="tiles" />
              </button>}</Show>
              <Show when={!run().tick || done()} fallback={
                <div class="rush-build" aria-label={label.build}>
                  <For each={skills.filter(k => run().rank(k))}>{k =>
                    <span data-yarn={yarn(k)}>
                      <Badge item={k} />{name(k)} {!rare(k) && run().rank(k)}
                      {empowered(run().build, k) && " · " + label.attuned}
                    </span>
                  }</For>
                  <strong>{label.captured(run().captured)}</strong>
                  <For each={[...run().active]}>{b =>
                    <strong><Recipe bond={b} />{label.bonds[b][0]}</strong>
                  }</For>
                </div>
              }>
                <div class="rush-mode">
                  <Segmented label={label.mode} value={challenge() ? "daily" : "random"}
                    options={[{ value: "random", label: label.random }, { value: "daily", label: label.daily }]}
                    onChange={mode => { game.mode(mode === "daily"); focus(); }} />
                  <Show when={best()} fallback={<small>{challenge() ? label.dailyHint : label.goal}</small>}>{tape =>
                    <button type="button" onClick={() => { game.watch(tape()); focus(); }}
                      title={tape().gate ? label.fromGate(tape().gate!.act + 1) : label.playback}>
                      {label.best(tape().points)} · {label.playback}
                    </button>
                  }</Show>
                </div>
              </Show>
              <div class="rush-actions">
                <button type="button" class="loom-main" onClick={start}>{action()}</button>
                <Auto />
              </div>
            </>}>
              <div class="rush-controls">
                <span><strong>{status()}</strong>
                  <small>{boss() ? countdown() :
                    label.loops(run().loops) + " · " + label.points(run().points)}</small>
                </span>
                <Auto />
                <button class="loom-main" type="button" disabled={run().dash > 0}
                  onClick={() => { game.dash(); focus(); }}>
                  {run().charge ? label.ready : label.dash}{run().dash > 0 && " " + run().dash.toFixed(1)}
                </button>
              </div>
            </Show>
          </Show>
        </div>
      }>
        <Show when={!run().routes.length} fallback={
          <div class="rush-paths">
            <Fork paths={run().routes} seed={run().seed} act={run().act} choose={choose} />
            <div class="rush-actions">
              <Show when={run().canFinish}>
                <button type="button" class="rush-redraw" onClick={() => choose(2)}>{label.finish}</button>
              </Show>
              <Auto />
            </div>
          </div>
        }>
          <div class="rush-offer">
            <div>
              <strong>{rare(run().choices[0]) ? label.chooseRelic : label.choose}</strong>
              <span>{label.weaponsHeld(run().held)} · {level()}</span>
            </div>
            <Show when={run().build} keyed>{build =>
              <For each={run().choices} keyed={skill => skill}>{(skill, i) =>
                <Card skill={skill()} index={i()} build={build} choose={() => choose(i())} />
              }</For>
            }</Show>
            <footer class="rush-actions">
              <Show when={!rare(run().choices[0])}>
                <button type="button" class="rush-redraw" disabled={!run().rerolls}
                  onClick={redraw}>{label.redraw(run().rerolls)}</button>
              </Show>
              <Auto />
            </footer>
          </div>
        </Show>
      </Show>
    </div>
    <Show when={album()}><Album runs={saved().pieces} view={show} hidden={!!viewed()} /></Show>
    <Show when={viewed()}>{art => <Textile art={art()} still={still()} />}</Show>
  </section>;
}
