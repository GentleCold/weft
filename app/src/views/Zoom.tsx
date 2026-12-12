// A picture or a diagram, looked at closely over everything else: dragged to
// move it, pinched or scrolled to change its size, tapped twice to switch
// between the whole of it and its real size.

import { createSignal, onSettled, Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import type { Zoomed } from "../state/ui";
import { t } from "../strings";
import { Icon } from "./ui";

/** Room kept free around a picture that is shown whole. */
const MARGIN = 20;
/** Shown whole at less than this share of its real size, a picture cannot be read. */
const READABLE = 0.6;

export function Zoom(props: { zoomed: Zoomed; onClose: () => void }): JSX.Element {
  let stage!: HTMLDivElement;
  let body!: HTMLDivElement;
  // The gestures change these many times a frame, so they are plain
  // variables written straight to the element; only the figure is a signal.
  let width = 0;
  let height = 0;
  let scale = 1;
  let x = 0;
  let y = 0;
  let whole = 1;
  const [percent, setPercent] = createSignal(100);

  const draw = () => {
    body.style.width = `${width * scale}px`;
    body.style.height = `${height * scale}px`;
    body.style.transform = `translate(${x}px, ${y}px)`;
    setPercent(Math.round(scale * 100));
  };
  /** The whole picture, in the middle. A drawing may grow to fill the
   *  window; a picture is not shown larger than it is. */
  const fit = () => {
    const room = stage.getBoundingClientRect();
    const most = props.zoomed.kind === "drawing" ? 3 : 1;
    whole = Math.min((room.width - 2 * MARGIN) / width, (room.height - 2 * MARGIN) / height, most);
    scale = whole;
    x = (room.width - width * scale) / 2;
    y = (room.height - height * scale) / 2;
    draw();
  };
  /** How a picture opens: whole, or, where that leaves it too small to read,
   *  at its real size from its start, as far as its short side has room. */
  const start = () => {
    fit();
    if (whole >= READABLE) return;
    const room = stage.getBoundingClientRect();
    const wide = room.width - 2 * MARGIN;
    const high = room.height - 2 * MARGIN;
    scale = Math.min(1, Math.max(wide / width, high / height));
    x = width * scale > wide ? MARGIN : (room.width - width * scale) / 2;
    y = height * scale > high ? MARGIN : (room.height - height * scale) / 2;
    draw();
  };
  /** Changes the size by `factor`, the point at (`px`, `py`) staying put. */
  const zoomAt = (px: number, py: number, factor: number) => {
    const next = Math.min(Math.max(scale * factor, Math.min(whole, 1) / 2), Math.max(8, whole * 4));
    x = px - ((px - x) * next) / scale;
    y = py - ((py - y) * next) / scale;
    scale = next;
    draw();
  };
  const zoomMiddle = (factor: number) => {
    const room = stage.getBoundingClientRect();
    zoomAt(room.width / 2, room.height / 2, factor);
  };
  const measured = (w: number, h: number) => {
    if (!(w > 0 && h > 0)) return;
    width = w;
    height = h;
    body.classList.add("ready");
    start();
  };

  const fingers = new Map<number, { x: number; y: number }>();
  let dragged = false;
  // Where the press began. The stage captures the pointer, so the click
  // that follows names the stage whatever lies under it.
  let beside = false;
  const spread = () => {
    const [a, b] = [...fingers.values()];
    return { gap: Math.hypot(a.x - b.x, a.y - b.y), x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  };
  const onDown = (event: PointerEvent) => {
    if ((event.target as Element).closest("button")) return;
    stage.setPointerCapture(event.pointerId);
    if (fingers.size === 0) {
      dragged = false;
      beside = event.target === stage;
    }
    fingers.set(event.pointerId, { x: event.clientX, y: event.clientY });
  };
  const onMove = (event: PointerEvent) => {
    const was = fingers.get(event.pointerId);
    if (!was) return;
    const before = fingers.size === 2 ? spread() : null;
    fingers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (before) {
      const after = spread();
      x += after.x - before.x;
      y += after.y - before.y;
      zoomAt(after.x, after.y, after.gap / Math.max(before.gap, 1));
      dragged = true;
    } else if (fingers.size === 1) {
      x += event.clientX - was.x;
      y += event.clientY - was.y;
      if (Math.hypot(event.movementX, event.movementY) > 0) dragged = true;
      draw();
    }
  };
  const onUp = (event: PointerEvent) => fingers.delete(event.pointerId);
  const onWheel = (event: WheelEvent) => {
    event.preventDefault();
    // A pinch on a trackpad arrives as a wheel with Ctrl held, in small steps.
    zoomAt(event.clientX, event.clientY, Math.exp(-event.deltaY * (event.ctrlKey ? 0.01 : 0.0015)));
  };
  const onTwice = (event: MouseEvent) => {
    if ((event.target as Element).closest("button")) return;
    if (Math.abs(scale - whole) > 0.01) fit();
    else zoomAt(event.clientX, event.clientY, Math.max(1 / whole, 2));
  };

  onSettled(() => {
    if (props.zoomed.kind === "drawing") {
      const box = body.querySelector("svg")?.viewBox.baseVal;
      measured(box?.width ?? 0, box?.height ?? 0);
    }
    // Before any dialog under the picture hears of the key.
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") props.onClose();
      else if (event.key === "+" || event.key === "=") zoomMiddle(1.25);
      else if (event.key === "-") zoomMiddle(0.8);
      else if (event.key === "0") fit();
      else return;
      event.stopPropagation();
      event.preventDefault();
    };
    const onResize = () => width && fit();
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", onResize);
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", onResize);
    };
  });

  return (
    <div
      class="zoom"
      ref={stage}
      role="dialog"
      aria-modal="true"
      aria-label={t.zoom.title}
      onPointerDown={onDown}
      onPointerMove={onMove}
      onPointerUp={onUp}
      onPointerCancel={onUp}
      onDblClick={onTwice}
      onClick={() => beside && !dragged && props.onClose()}
    >
      <Show
        when={props.zoomed.kind === "image" && props.zoomed}
        fallback={
          <div class="zoom-body" ref={body} innerHTML={props.zoomed.kind === "drawing" ? props.zoomed.svg : ""} />
        }
      >
        {(image) => (
          <div class="zoom-body" ref={body}>
            <img
              src={image().url}
              alt={image().label}
              draggable={false}
              onLoad={(event) => measured(event.currentTarget.naturalWidth, event.currentTarget.naturalHeight)}
            />
          </div>
        )}
      </Show>
      <div class="zoom-bar">
        <button type="button" title={t.zoom.smaller} aria-label={t.zoom.smaller} onClick={() => zoomMiddle(0.8)}>
          <Icon name="minus" />
        </button>
        <button type="button" class="zoom-figure" title={t.zoom.whole} onClick={fit}>
          {percent()}%
        </button>
        <button type="button" title={t.zoom.larger} aria-label={t.zoom.larger} onClick={() => zoomMiddle(1.25)}>
          <Icon name="plus" />
        </button>
        <button type="button" title={t.common.close} aria-label={t.common.close} onClick={props.onClose}>
          <Icon name="close" />
        </button>
      </div>
    </div>
  );
}
