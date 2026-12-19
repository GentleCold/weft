import { createEffect, createMemo, createSignal, For, Show } from "solid-js";

import { inTauri, touch } from "../lib/device";
import { saveDocument } from "../lib/documentSave";
import {
  GOLD, KEEP, LIMIT, optimal, palettes, patterns, raised, rowLimit, sample, shaft, stars, startWork, streak, swap,
  target, unbound, widths, wif, type Fabric, type Page, type Work,
} from "../lib/weaving";
import { saveOnDevice, savingFile } from "../state/download";
import type { WeavingState as State } from "../state/weaving";
import { t } from "../strings";
import { drawFabric, type Face } from "./weaveArt";
import { Icon, IconButton, Segmented } from "./ui";
import { previewVisibility } from "./visibility";
import "../styles/weaving.css";

const word = t.weaving;
const pages: Page[] = ["shuttle", "cross", "puzzle", "free"];
const faces: Face[] = ["front", "back", "draft"];
const slots = (n: number) => Array.from({ length: n }, (_, i) => i);
const name = (w: Fabric) => word.patterns[w.pattern];
const score = (w: Work) => w.game === "puzzle" ? word.stars(stars(w), w.moves)
  : w.game === "cross" ? t.loom.points(w.points) : word.dims(w.ends, w.rows.length);

export function GameTabs(props: { page: Page; onChange: (page: Page) => void }) {
  return <div class="weave-tabs">
    <Segmented label={word.games} value={props.page}
      options={pages.map(value => ({ value, label: word[value] }))} onChange={props.onChange} />
  </div>;
}

function FabricView(props: { cloth: Fabric; loom?: boolean; face?: Face; count?: number; small?: boolean }) {
  let canvas!: HTMLCanvasElement;
  const preview = props.small ? previewVisibility() : undefined;
  createEffect(() => {
    if (preview && !preview.visible()) return;
    return [props.cloth, props.face, props.count, props.loom] as const;
  }, value => {
    if (!value) return;
    const [w, face, count, loom] = value;
    drawFabric(canvas, w, face ?? "front", count ?? w.rows.length, !!loom);
  });
  return <canvas ref={el => { canvas = el; preview?.ref(el); }}
    width={props.small ? 288 : 1080} height={props.small ? 202 : 758} aria-label={name(props.cloth)} />;
}

function groupColor(w: Work, i: number) {
  const end = patterns[w.pattern].threading.indexOf(String(i));
  return palettes[w.palette][w.warp[end]];
}

function Yarns(props: { palette: number; selected: number; select: (index: number) => void }) {
  return <div class="weave-yarns">
    <For each={slots(GOLD + 1)}>{i =>
      <button type="button" aria-label={i === GOLD ? word.gold : word.yarn(i + 1)}
        aria-pressed={props.selected === i ? "true" : "false"} onClick={() => props.select(i)}>
        <i style={{ background: palettes[props.palette][i] }} />
      </button>
    }</For>
  </div>;
}

export function Presets({ studio: s }: { studio: State }) {
  const [index, choose] = createSignal(s.work().pattern);
  const [palette, color] = createSignal(s.work().palette);
  const [ends, density] = createSignal(s.work().ends);
  const plan = createMemo(() => startWork(s.work().game, index(), palette(), ends()));
  const [ink, dye] = createSignal(0);
  const [dyed, paint] = createSignal<number[]>([]);
  const design = createMemo(() => {
    const w = plan();
    return { ...w, warp: w.warp.map((v, i) => dyed()[shaft(w, i)] ?? v) };
  });
  return <div class="weave-presets">
    <div class="weave-scroll">
      <div class="weave-grid">
        <For each={slots(patterns.length)}>{i =>
          <button type="button" aria-pressed={index() === i ? "true" : "false"} onClick={() => {
            choose(i); color(i % palettes.length); paint([]);
          }}>
            <FabricView small cloth={sample(startWork("free", i))} />
            <strong>{word.patterns[i]}</strong><small>{word.shaft(patterns[i].shafts)}</small>
          </button>
        }</For>
      </div>
    </div>
    <div class="weave-config">
      <div class="weave-line">
        <strong>{name(plan())}</strong>
        <span>{word.colors[palette()]} · {word.levels[patterns[index()].shafts - 4]}</span>
      </div>
      <div class="weave-swatches" role="group" aria-label={word.palette}>
        <For each={palettes}>{(colors, i) =>
          <button type="button" aria-label={word.colors[i()]} aria-pressed={palette() === i() ? "true" : "false"}
            onClick={() => color(i())}>
            <For each={colors.slice(0, 5)}>{tone => <i style={{ background: tone }} />}</For>
          </button>
        }</For>
      </div>
      <Show when={s.free()}>
        <Segmented label={word.density} value={String(ends())} onChange={n => density(Number(n))}
          options={widths.map(n => ({ value: String(n), label: word.width(n) }))} />
        <div class="weave-line"><strong>{word.warp}</strong><span>{word.warpHint}</span></div>
        <Yarns palette={palette()} selected={ink()} select={dye} />
        <div class="weave-warp">
          <For each={slots(patterns[index()].shafts)}>{i =>
            <button type="button" aria-label={word.group(i + 1)} onClick={() => {
              const copy = [...dyed()];
              copy[i] = ink();
              paint(copy);
            }}>
              <i style={{ background: groupColor(design(), i) }} />
              {i + 1}
            </button>
          }</For>
        </div>
      </Show>
      <div class="loom-actions">
        <FabricView small cloth={sample(design())} />
        <button type="button" class="loom-main" onClick={() => void s.replace(design())}>{word.use}</button>
      </div>
    </div>
  </div>;
}

function Shafts({ studio: s }: { studio: State }) {
  const w = s.work;
  const n = () => patterns[w().pattern].shafts;
  const goal = () => target(w().pattern, w().rows.length).lift;
  return <div class="weave-shafts">
    <div class="weave-cords">
      <For each={slots(n())}>{i => {
        const up = () => raised(w().lift, i);
        const wanted = () => raised(goal(), i);
        const color = () => groupColor(w(), i);
        return <div class="weave-cord" style={{ "--yarn": color() }}>
          <Show when={s.free()} fallback={<>
            <i class={{ ring: true, upper: wanted(), aligned: up() === wanted() }} />
            <i role="img" aria-label={word.shaftState(i + 1, up())} class={{ bead: true, upper: up() }} />
          </>}>
            <button type="button" aria-label={word.shaftState(i + 1, up())} aria-pressed={up() ? "true" : "false"}
              onClick={() => s.press(i)}>
              <i class={{ bead: true, upper: up() }} />
              <span>{i + 1}</span>
            </button>
          </Show>
        </div>;
      }}</For>
    </div>
    <Show when={!s.free()}>
      <div class="weave-switches" style={{ "margin-inline": (50 / n()) + "%" }}>
        <For each={slots(n() - 1)}>{i =>
          <button type="button" aria-label={word.swap(i + 1)} class={{ guided: s.goal() === i }}
            disabled={swap(w().lift, i) === w().lift || s.puzzle() && !s.moves()} onClick={() => s.press(i)}>
            <Icon name="exchange" /><Show when={!touch}>{i + 1}</Show>
          </button>
        }</For>
      </div>
    </Show>
  </div>;
}

export function Weaving({ studio: s }: { studio: State }) {
  const w = s.work;
  const progress = () => !!s.draft() && (w().moves > 0 || w().rows.length > 0);
  const information = () => {
    if (s.puzzle()) return s.stuck() ? word.exhausted : word.left(s.moves());
    if (s.free()) return word.pick(w().rows.length + 1);
    return t.loom.points(w().points);
  };
  const feedback = () => {
    if (s.stuck()) return word.exhausted;
    const next = s.goal();
    if (next !== undefined) return word.guide(next + 1);
    if (s.match()) return word.match;
    if (s.puzzle()) return word.best(optimal(w().pattern));
    if (w().rows.at(-1)?.yarn === GOLD) return word.gold;
    return streak(w()) ? word.hits(streak(w())) : w().rows.length ? word.missed : word.align;
  };
  const open = () => s.pick(true);
  const instructions = () => s.free() ? word.freeHint : s.puzzle() ? word.puzzleHint :
    s.timed() ? word.crossHint : word.untimed;
  const preview = createMemo(() => {
    if (!s.playing()) return progress() ? w() : sample(w());
    const row = { lift: w().lift, yarn: w().yarn };
    return { ...w(), rows: [...w().rows, row] };
  });
  return <div class="weave-game">
    <div class="weave-art">
      <div class="weave-line">
        <strong class="weave-pattern">{name(w())}</strong>
        <span>{s.playing() || progress() ? t.loom.row(w().rows.length + 1, rowLimit(w().game)) :
          word.colors[w().palette] + " · " + word.shaft(patterns[w().pattern].shafts)}</span>
      </div>
      <div class="weave-beam">
        <FabricView cloth={preview()} loom />
        <Show when={s.playing()}>
          <i class="weave-reed" style={{ top: (100 * (2.1 + Math.min(24, preview().rows.length)) / 28.2) + "%" }} />
        </Show>
      </div>
    </div>
    <div class="weave-tools">
      <Show when={s.playing()} fallback={<>
        <div class="weave-line">
          <strong>{progress() ? t.loom.paused : word.levels[patterns[w().pattern].shafts - 4]}</strong>
          <span>{progress() ? information() : s.puzzle() ? word.best(optimal(w().pattern)) :
            s.free() ? word.width(w().ends) : s.timed() ? word.dims(w().ends, rowLimit(w().game)) :
              word.practice}</span>
        </div>
        <p>{instructions()}</p>
        <Show when={!touch && !s.free()}><small>{word.keyboard}</small></Show>
        <div class="loom-actions">
          <button type="button" class="loom-other" onClick={open}>{word.choose}</button>
          <button type="button" class="loom-main" onClick={() => s.start()}>
            {s.draft() && progress() ? word.resume : s.puzzle() ? word.solve : s.free() ? word.create : word.start}
          </button>
        </div>
      </>}>
        <Show when={s.timed()}><div class="weave-clock"><i ref={s.setBar} /></div></Show>
        <div class="weave-line">
          <strong>{s.free() ? word.weft : information()}</strong>
          <span role="status">{s.free() ? word.width(w().ends) : feedback()}</span>
        </div>
        <Show when={s.free()}>
          <Yarns palette={w().palette} selected={w().yarn} select={yarn => s.update({ ...w(), yarn })} />
        </Show>
        <Shafts studio={s} />
        <div class="loom-actions">
          <IconButton icon="pause" label={t.loom.pause} onClick={s.pause} />
          <Show when={s.free() || s.puzzle()}>
            <IconButton icon="rewind" label={s.free() ? word.undo : word.undoSwap} onClick={s.undo}
              disabled={s.free() ? !w().rows.length : !s.trail().length} />
          </Show>
          <Show when={s.puzzle()}>
            <IconButton icon="question" label={word.hint} disabled={s.match() || s.stuck()}
              onClick={() => s.showTip(!s.tip())} />
          </Show>
          <Show when={s.free()}>
            <button class="loom-other" type="button" onClick={() => s.commit(true)}>{word.repeat}</button>
          </Show>
          <button class="loom-main" type="button" disabled={s.puzzle() && !s.match() && !s.stuck()}
            onClick={() => s.stuck() ? s.again(w()) : s.commit()}>{s.stuck() ? word.restart : word.commit}</button>
          <Show when={s.free()}>
            <button class="loom-other" type="button" disabled={!w().rows.length}
              onClick={() => s.finish(w())}>{word.finish}</button>
          </Show>
        </div>
      </Show>
    </div>
  </div>;
}

export function WovenAlbum({ studio: s }: { studio: State }) {
  return <Show when={s.saved().pieces.length}>
    <p>{word.woven} · {t.loom.kept(KEEP)}</p>
    <For each={s.saved().pieces}>{w =>
      <button type="button" class="weave-thumb" onClick={() => s.view(w)}>
        <FabricView small cloth={w} /><span>{name(w)}</span><small>{score(w)}</small>
      </button>
    }</For>
  </Show>;
}

function download(w: Work, face?: Face) {
  return saveOnDevice(async progress => {
    const filename = "Weft-" + (w.pattern + 1) + (face ? "-" + face + ".png" : ".wif");
    let blob: Blob;
    if (face) {
      const canvas = document.createElement("canvas");
      canvas.width = 2880;
      drawFabric(canvas, w, face, w.rows.length, false);
      blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(data => data ? resolve(data) : reject()));
    } else blob = new Blob([wif(w)], { type: "text/plain" });
    if (inTauri) return saveDocument(blob, filename, progress);
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = filename;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(link.href), 30000);
    return true;
  });
}

export function Textile(props: { studio: State; work: Work }) {
  const s = props.studio, w = () => props.work;
  const [face, turn] = createSignal<Face>("front");
  const [zoom, enlarge] = createSignal(false);
  const [step, seek] = createSignal(w().rows.length);
  const loose = createMemo(() => unbound(w()));
  createEffect(s.replay, playing => {
    if (!playing) return;
    const timer = window.setInterval(() => {
      const n = step() + 1;
      seek(n);
      if (n >= w().rows.length) s.animate(false);
    }, 220);
    return () => window.clearInterval(timer);
  });
  const replay = () => {
    if (!s.replay() && step() === w().rows.length) seek(0);
    s.animate(!s.replay());
  };
  return <div class="weave-piece">
    <div class="weave-line">
      <strong>{name(w())}</strong>
      <span>{word[w().game]} · {w().game === "free" ? word.colors[w().palette] : score(w())}</span>
    </div>
    <Segmented label={word.record} value={face()} onChange={turn}
      options={faces.map(value => ({ value, label: word[value] }))} />
    <div class="weave-fabric">
      <button type="button" aria-label={zoom() ? word.reduce : word.zoom} aria-pressed={zoom() ? "true" : "false"}
        onClick={() => enlarge(!zoom())}>
        <FabricView cloth={w()} count={step()} face={face()} />
      </button>
    </div>
    <div class="weave-line">
      <Show when={!s.still()}>
        <button type="button" onClick={replay}>{s.replay() ? t.loom.pause : word.film}</button>
      </Show>
      <input aria-label={word.progress} type="range" min="0" max={w().rows.length} value={step()}
        onInput={e => { s.animate(false); seek(e.currentTarget.valueAsNumber); }} />
      <span>{word.dims(w().ends, step())}</span>
    </div>
    <small>{face() === "draft" ? word.faceHint : loose() ? word.loose(loose()) : word.wifHint}</small>
    <div class="weave-exports">
      <button type="button" disabled={savingFile()} onClick={() => void download(w(), face())}>
        <Icon name="download" />{word.save}
      </button>
      <button type="button" disabled={savingFile()} onClick={() => void download(w())}>{word.file}</button>
    </div>
    <div class="loom-actions">
      <Show when={w().game !== "free"}>
        <button type="button" class="loom-other" onClick={() => s.again(w())}>{word.retry}</button>
      </Show>
      <Show when={w().rows.length < LIMIT}>
        <button type="button" class="loom-other" onClick={() => s.extend(w())}>{word.extend}</button>
      </Show>
      <button type="button" class="loom-main" onClick={() => s.again(w(), true)}>{word.solveNext}</button>
    </div>
  </div>;
}
