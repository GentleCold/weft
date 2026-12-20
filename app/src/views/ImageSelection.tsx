import { createSignal, onSettled, Show } from "solid-js";
import { captureDrag } from "../lib/drag";
import { attach } from "../state/attachments";
import { hideViewer, returnToChat, selected } from "../state/ui";
import { t } from "../strings";
import { Button } from "./ui";

interface Point { x: number; y: number }
interface Area extends Point { width: number; height: number }

function point(event: PointerEvent, frame: DOMRect) {
  return {
    x: Math.max(0, Math.min(1, (event.clientX - frame.left) / frame.width)),
    y: Math.max(0, Math.min(1, (event.clientY - frame.top) / frame.height)),
  };
}

// Crop only the decoded local image, never a screenshot of the rest of
// the user's desktop. Bound the canvas allocation for large camera images.
async function extract(image: HTMLImageElement, area: Area) {
  const { naturalWidth: w, naturalHeight: h } = image;
  const x = Math.floor(w * area.x), y = Math.floor(h * area.y);
  const width = Math.min(w - x, Math.ceil(w * area.width));
  const height = Math.min(h - y, Math.ceil(h * area.height));
  if (!width || !height) throw new Error();
  const scale = Math.min(1, 2560 / Math.max(width, height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error();
  ctx.drawImage(image, x, y, width, height, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done));
  if (!blob) throw new Error();
  return new File([blob], t.zoom.cropName, { type: blob.type });
}

export function ImageSelection(props: { image: () => HTMLImageElement; id: string; cancel: () => void; done: () => void }) {
  let layer!: HTMLDivElement;
  onSettled(() => {
    const image = props.image();
    const resize = new ResizeObserver(() => {
      const rect = image.getBoundingClientRect();
      const stage = layer.parentElement!;
      const frame = stage.getBoundingClientRect();
      Object.assign(layer.style, {
        left: rect.left - frame.left - stage.clientLeft + "px", top: rect.top - frame.top - stage.clientTop + "px",
        width: rect.width + "px", height: rect.height + "px" });
    });
    resize.observe(image);
    resize.observe(layer.parentElement!);
    return () => resize.disconnect();
  });
  let start: Point | undefined;
  let pointer: number | undefined;
  const [area, setArea] = createSignal<Area>();
  const [busy, setBusy] = createSignal(false);
  const [problem, warn] = createSignal("");
  const release = () => { start = pointer = undefined; };
  const down = (e: PointerEvent) => {
    if (busy() || start || !captureDrag(layer, e, release)) return;
    e.stopPropagation();
    start = point(e, layer.getBoundingClientRect());
    pointer = e.pointerId;
    setArea(undefined);
    warn("");
  };
  const move = (e: PointerEvent) => {
    if (!start || pointer !== e.pointerId) return;
    const frame = layer.getBoundingClientRect();
    const at = point(e, frame);
    const width = Math.abs(at.x - start.x), height = Math.abs(at.y - start.y);
    setArea(width * frame.width >= 4 && height * frame.height >= 4
      ? { x: Math.min(at.x, start.x), y: Math.min(at.y, start.y), width, height } : undefined);
  };
  const insert = async () => {
    const part = area();
    if (!part || busy()) return;
    setBusy(true);
    try {
      const file = await extract(props.image(), part);
      if (!layer.isConnected) return;
      if (selected() !== props.id || !attach(props.id, [file])) return warn(t.thread.noInput);
      hideViewer();
      returnToChat();
      props.done();
    } catch {
      warn(t.zoom.cropFailed);
    } finally { setBusy(false); }
  };
  return <>
    <div ref={layer} class="region" onPointerDown={down} onPointerMove={move}
      onPointerUp={(e) => { move(e); if (e.pointerId === pointer) release(); }}
      onLostPointerCapture={release}>
      <Show when={area()}>{(value) => <div class="region-box" style={{
        left: value().x * 100 + "%", top: value().y * 100 + "%",
        width: value().width * 100 + "%", height: value().height * 100 + "%",
      }} />}</Show>
    </div>
    <div class="region-actions">
      <span role="status">{problem() || (!area() && t.zoom.cropHint)}</span>
      <Button onClick={props.cancel}>{t.common.cancel}</Button>
      <Button kind="primary" disabled={busy() || !area()} onClick={insert}>{t.zoom.insertCrop}</Button>
    </div>
  </>;
}
