import { createEffect, createMemo, createSignal, For, Show } from "solid-js";

import { inTauri } from "../lib/device";
import { saveDocument } from "../lib/documentSave";
import { KEEP, readShelf, type Piece } from "../lib/loom";
import { landscapes, ribbons, textiles, unbound, weaveRush, wif, type Fabric, type Landscape } from "../lib/weaving";
import { saveOnDevice, savingFile } from "../state/download";
import { profileKey } from "../state/pairing";
import { t } from "../strings";
import { drawCloth } from "./loomArt";
import { Icon, Segmented } from "./ui";
import { previewVisibility } from "./visibility";
import { drawFabric, type Face } from "./weaveArt";
import "../styles/weaving.css";

const word = t.weaving;
const faces: Face[] = ["front", "back", "draft"];

export type Artwork = { title: string; cloth: Fabric } | { title: string; landscape: Landscape };

export function woven(run: Piece): Artwork {
  const cloth = weaveRush(run);
  return { title: word.colors[cloth.palette], cloth };
}

export function FabricView(props: { art: Artwork; face?: Face; count?: number; small?: boolean }) {
  let canvas!: HTMLCanvasElement;
  const preview = props.small ? previewVisibility() : undefined;
  createEffect(() => {
    if (preview && !preview.visible()) return;
    return [props.art, props.face, props.count] as const;
  }, value => {
    if (!value) return;
    const [art, face, count] = value;
    if ("cloth" in art) drawFabric(canvas, art.cloth, face ?? "front", count ?? art.cloth.rows.length);
    else drawCloth(canvas, art.landscape);
  });
  return <canvas ref={el => { canvas = el; preview?.ref(el); }}
    width={props.small ? 288 : 1080} height={props.small ? 181 : 680} aria-label={props.art.title} />;
}

export function Album(props: { runs: Piece[]; hidden: boolean; view: (art: Artwork) => void }) {
  const previous: Artwork[] = [];
  let failed = false;
  for (const key of ["weft.expedition", "weft.rush"]) {
    try {
      const earlier = readShelf(localStorage.getItem(profileKey(key)), true);
      previous.push(...earlier.pieces.map(woven));
    } catch { failed = true; }
  }
  try {
    for (const cloth of ribbons(localStorage.getItem(profileKey("weft.glow")))) {
      previous.push({ title: word.colors[cloth.palette], cloth });
    }
  } catch { failed = true; }
  try {
    for (const { pattern, fabric } of textiles(localStorage.getItem(profileKey("weft.weaving")))) {
      previous.push({ title: word.patterns[pattern], cloth: fabric });
    }
  } catch { failed = true; }
  try {
    for (const landscape of landscapes(localStorage.getItem(profileKey("weft.loom")))) {
      previous.push({ title: t.loom.names[landscape.seed % t.loom.names.length], landscape });
    }
  } catch { failed = true; }
  return <div class="loom-album" hidden={props.hidden}>
    <Show when={props.runs.length} fallback={<Show when={!previous.length}><p>{t.loom.empty}</p></Show>}>
      <p>{t.loom.kept(KEEP)}</p>
      <For each={props.runs}>{run => {
        const art = woven(run);
        return <button type="button" onClick={() => props.view(art)}>
          <FabricView small art={art} />{art.title}<small>{t.loom.points(run.points)}</small>
        </button>;
      }}</For>
    </Show>
    <Show when={previous.length}><p>{t.loom.earlier}</p></Show>
    <For each={previous}>{art =>
      <button type="button" onClick={() => props.view(art)}><FabricView small art={art} />{art.title}</button>
    }</For>
    <Show when={failed}><p role="alert">{t.loom.unavailable}</p></Show>
  </div>;
}

function download(w: Fabric, face?: Face) {
  return saveOnDevice(async progress => {
    const filename = "Weft-" + w.ends + "x" + w.rows.length + (face ? "-" + face + ".png" : ".wif");
    let blob: Blob;
    if (face) {
      const canvas = document.createElement("canvas");
      // A long draft can exceed the WebKit canvas budget at full width.
      const aspect = Math.max(1, w.rows.length / 36);
      canvas.width = Math.min(2880, Math.floor(Math.sqrt(16_000_000 / aspect)));
      drawFabric(canvas, w, face, w.rows.length);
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

export function Textile(props: { art: Artwork; still: boolean }) {
  const art = props.art;
  if ("landscape" in art) return <div class="weave-piece"><FabricView art={art} /></div>;
  const w = art.cloth;
  const [replaying, animate] = createSignal(false);
  const [face, turn] = createSignal<Face>("front");
  const [zoom, enlarge] = createSignal(false);
  const [step, seek] = createSignal(w.rows.length);
  const loose = createMemo(() => unbound(w));
  createEffect(() => replaying() && !props.still, playing => {
    if (!playing) return;
    const timer = window.setInterval(() => {
      const n = step() + 1;
      seek(n);
      if (n >= w.rows.length) animate(false);
    }, 220);
    return () => window.clearInterval(timer);
  });
  const replay = () => {
    if (!replaying() && step() === w.rows.length) seek(0);
    animate(!replaying());
  };
  return <div class="weave-piece">
    <div class="weave-line"><strong>{word.dims(w.ends, w.rows.length)}</strong></div>
    <Segmented label={word.record} value={face()} onChange={turn}
      options={faces.map(value => ({ value, label: word[value] }))} />
    <div class="weave-fabric">
      <button type="button" aria-label={zoom() ? word.reduce : word.zoom} aria-pressed={zoom() ? "true" : "false"}
        onClick={() => enlarge(!zoom())}>
        <FabricView art={art} count={step()} face={face()} />
      </button>
    </div>
    <div class="weave-line">
      <Show when={!props.still}>
        <button type="button" onClick={replay}>{replaying() ? word.pause : word.film}</button>
      </Show>
      <input aria-label={word.progress} type="range" min="0" max={w.rows.length} value={step()}
        onInput={e => { animate(false); seek(e.currentTarget.valueAsNumber); }} />
      <span>{word.dims(w.ends, step())}</span>
    </div>
    <small>{face() === "draft" ? word.faceHint : loose() ? word.loose(loose()) : word.wifHint}</small>
    <div class="weave-exports">
      <button type="button" disabled={savingFile()} onClick={() => void download(w, face())}>
        <Icon name="download" />{word.save}
      </button>
      <button type="button" disabled={savingFile()} onClick={() => void download(w)}>{word.file}</button>
    </div>
  </div>;
}
