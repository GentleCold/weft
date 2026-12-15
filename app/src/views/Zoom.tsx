// A picture or a diagram, looked at closely over everything else: dragged to
// move it, pinched or scrolled to change its size, tapped twice to switch
// between the whole of it and its real size.

import { createSignal, onSettled, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { captureDrag } from "../lib/drag";

import { baseName } from "../lib/paths";
import { fileOf, reloadFile } from "../state/files";
import { isPinned, temporaryPins, togglePicture } from "../state/pictures";
import { docked, setZoomed, view, type Zoomed } from "../state/ui";
import { t } from "../strings";
import { Icon, IconButton } from "./ui";

export function Zoom(props: { zoomed: Zoomed; onClose: () => void }): JSX.Element {
  let stage!: HTMLDivElement;
  let body!: HTMLDivElement;
  const shown = untrack(() => props.zoomed);
  const gallery = shown.kind === "image" ? shown : null;
  const slide = gallery?.slides[gallery.index];
  const picture = slide && "path" in slide ? slide : null;
  const label = slide?.label || (picture ? baseName(picture.path) : "");
  const pinned = () => !!gallery && !!picture && isPinned(gallery.sessionId, picture.path);
  const openFile = () => {
    if (!gallery || !picture) return;
    const { path } = picture;
    const name = label && baseName(path).endsWith(`-${label}`) ? label : undefined;
    const siblings = gallery.slides.filter((entry) => "path" in entry);
    view({ kind: "file", sessionId: gallery.sessionId, path, name, siblings });
  };
  const toggle = () => {
    if (!gallery || !picture) return;
    if (!pinned() && docked()) openFile();
    togglePicture(gallery.sessionId, picture);
  };
  const [broken, setBroken] = createSignal(false);
  const file = () => gallery && picture ? fileOf(gallery.sessionId, picture.path) : null;
  const source = () => {
    if (slide && "url" in slide) return slide.url;
    const state = file();
    return state?.status === "ready" ? state.file.url : null;
  };
  const message = () => {
    const state = file();
    if (state?.status === "loading") return t.item.imageLoading;
    if (state?.status === "ready" && !state.file.url) return t.viewer.tooLarge;
    return t.zoom.failed;
  };
  const count = gallery?.slides.length ?? 0;
  const index = gallery?.index ?? 0;
  const several = count > 1;
  const step = (by: number) => {
    if (gallery?.slides[index + by]) setZoomed({ ...gallery, index: index + by });
  };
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
    if (!width) return;
    const room = stage.getBoundingClientRect();
    const most = gallery ? 1 : 3;
    const inset = Math.min(64, Math.max(20, room.width * 0.05));
    const top = stage.querySelector(".zoom-head")?.getBoundingClientRect().bottom ?? 0;
    const bottom = stage.querySelector(".zoom-bar")!.getBoundingClientRect().top;
    whole = Math.max(0.001, Math.min((room.width - 2 * inset) / width, (bottom - top - 24) / height, most));
    scale = whole;
    x = (room.width - width * scale) / 2;
    y = (top + bottom - height * scale) / 2;
    draw();
  };
  /** Changes the size by `factor`, the point at (`px`, `py`) staying put. */
  const zoomAt = (px: number, py: number, factor: number) => {
    if (!width) return;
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
    fit();
  };

  const fingers = new Map<number, { x: number; y: number }>();
  let swipe: { x: number; y: number } | null = null;
  let dragged = false;
  // Where the press began. The stage captures the pointer, so the click
  // that follows names the stage whatever lies under it.
  let beside = false;
  const spread = () => {
    const [a, b] = [...fingers.values()];
    return { gap: Math.hypot(a.x - b.x, a.y - b.y), x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  };
  const onDown = (event: PointerEvent) => {
    if ((event.target as Element).closest("button, .zoom-head, .zoom-bar")) return;
    swipe = several && !fingers.size && event.pointerType === "touch" && scale <= whole
      ? { x: event.clientX, y: event.clientY } : null;
    if (fingers.size === 0) {
      dragged = false;
      beside = event.target === stage;
    }
    if (!captureDrag(stage, event, () => fingers.delete(event.pointerId))) return;
    fingers.set(event.pointerId, { x: event.clientX, y: event.clientY });
  };
  const onMove = (event: PointerEvent) => {
    const was = fingers.get(event.pointerId);
    if (!was || !stage.hasPointerCapture(event.pointerId)) return;
    const before = fingers.size === 2 ? spread() : null;
    fingers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (swipe) {
      if (Math.hypot(event.clientX - swipe.x, event.clientY - swipe.y) > 6) dragged = true;
      return;
    }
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
  const onUp = (event: PointerEvent) => {
    if (!fingers.delete(event.pointerId) || !swipe) return;
    const across = event.clientX - swipe.x;
    const down = event.clientY - swipe.y;
    swipe = null;
    if (event.type === "pointerup" && Math.abs(across) > Math.max(44, Math.abs(down) * 1.5)) {
      dragged = true;
      step(across < 0 ? 1 : -1);
    }
  };
  const onWheel = (event: WheelEvent) => {
    event.preventDefault();
    // A pinch on a trackpad arrives as a wheel with Ctrl held, in small steps.
    zoomAt(event.clientX, event.clientY, Math.exp(-event.deltaY * (event.ctrlKey ? 0.01 : 0.0015)));
  };
  const onTwice = (event: MouseEvent) => {
    if ((event.target as Element).closest("button, .zoom-head, .zoom-bar")) return;
    if (Math.abs(scale - whole) > 0.01) fit();
    else zoomAt(event.clientX, event.clientY, Math.max(1 / whole, 2));
  };

  onSettled(() => {
    const opener = document.activeElement;
    stage.focus({ preventScroll: true });
    if (shown.kind === "drawing") {
      const box = body.querySelector("svg")?.viewBox.baseVal;
      measured(box?.width ?? 0, box?.height ?? 0);
    }
    // Before any dialog under the picture hears of the key.
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") props.onClose();
      else if (event.key === "Tab") {
        const controls = [...stage.querySelectorAll<HTMLButtonElement>("button:enabled")];
        const focused = controls.findIndex((button) => button === document.activeElement);
        const next = focused < 0 ? (event.shiftKey ? -1 : 0) : focused + (event.shiftKey ? -1 : 1);
        controls.at(next % controls.length)?.focus();
      } else if (event.altKey || event.metaKey || event.ctrlKey) return;
      else if (several && event.key === "ArrowLeft") step(-1);
      else if (several && event.key === "ArrowRight") step(1);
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
      if (opener instanceof HTMLElement && opener.isConnected && !opener.closest(".zoom")) {
        opener.focus({ preventScroll: true });
      }
    };
  });

  return (
    <div
      class="zoom"
      ref={stage}
      role="dialog"
      tabindex={-1}
      aria-modal="true"
      aria-label={t.zoom.title}
      onPointerDown={onDown}
      onPointerMove={onMove}
      onPointerUp={onUp}
      onPointerCancel={onUp}
      onLostPointerCapture={onUp}
      onDblClick={onTwice}
      onClick={(event) => event.target === stage && beside && !dragged && props.onClose()}
    >
      <Show
        when={gallery}
        fallback={<div class="zoom-body" ref={body} innerHTML={shown.kind === "drawing" ? shown.svg : ""} />}
      >
        <div class="zoom-body" ref={body}>
          <Show when={source()} keyed>{(url) => (
            <img src={url} alt={label} draggable={false} onError={() => setBroken(true)}
              onLoad={(event) => {
                setBroken(false);
                measured(event.currentTarget.naturalWidth, event.currentTarget.naturalHeight);
              }} />
          )}</Show>
        </div>
        <Show when={!source() || broken()}>
          <div class="zoom-message" role="status">
            {message()}
            <Show when={gallery && picture && (broken() || file()?.status === "failed")}>
              <IconButton icon="refresh" label={t.viewer.reload} onClick={() => {
                setBroken(false);
                if (gallery && picture) reloadFile(gallery.sessionId, picture.path);
              }} />
            </Show>
          </div>
        </Show>
        <header class="zoom-head">
          <Show when={several}><small>{index + 1} / {count}</small></Show>
          <div class="zoom-title">
            <span title={label}>{label}</span>
            <Show when={picture && (pinned() || temporaryPins())}>
              <output>{temporaryPins() ? t.zoom.temporary : t.zoom.kept}</output>
            </Show>
          </div>
          <Show when={picture}>
            <IconButton icon="pin" on={pinned()} label={pinned() ? t.zoom.unpin : t.zoom.pin}
              disabled={!pinned() && (!source() || broken())} onClick={toggle} />
          </Show>
          <IconButton icon="close" label={t.common.close} onClick={props.onClose} />
        </header>
      </Show>
      <div class="zoom-bar">
        <Show when={several}>
          <IconButton icon="back" label={t.zoom.previous} disabled={index === 0} onClick={() => step(-1)} />
        </Show>
        <button type="button" title={t.zoom.smaller} aria-label={t.zoom.smaller} onClick={() => zoomMiddle(0.8)}>
          <Icon name="minus" />
        </button>
        <button type="button" class="zoom-figure" title={t.zoom.whole} onClick={fit}>
          {percent()}%
        </button>
        <button type="button" title={t.zoom.larger} aria-label={t.zoom.larger} onClick={() => zoomMiddle(1.25)}>
          <Icon name="plus" />
        </button>
        <Show when={picture}>
          <IconButton icon="folder" label={t.zoom.file} onClick={() => { openFile(); props.onClose(); }} />
        </Show>
        <Show when={several}>
          <IconButton icon="chevron" label={t.zoom.next} disabled={index === count - 1} onClick={() => step(1)} />
        </Show>
        <Show when={!gallery}><IconButton icon="close" label={t.common.close} onClick={props.onClose} /></Show>
      </div>
    </div>
  );
}
