// A picture or a diagram, looked at closely over everything else: dragged to
// move it, pinched or scrolled to change its size, tapped twice to switch
// between the whole of it and its real size.

import { createMemo, createSignal, onCleanup, onSettled, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { captureDrag } from "../lib/drag";

import { Download } from "./Download";
import { baseName } from "../lib/paths";
import { previewLayer } from "../state/back";
import { fileOf, reloadFile } from "../state/files";
import { openNote } from "../state/thread";
import { ImageSelection } from "./ImageSelection";
import { hideViewer, pinPreview, select, selected, setPinnedPreview, setZoomed, view, type Slide, type Zoomed } from "../state/ui";
import { t } from "../strings";
import { CopyMessage, Icon, IconButton } from "./ui";

let pictureHeight = 290;
export function Zoom(props: { zoomed: Zoomed; pinned?: boolean; onClose: () => void }): JSX.Element {
  let stage!: HTMLDivElement;
  let body!: HTMLDivElement;
  const shown = untrack(() => props.zoomed);
  const gallery = shown.kind === "image" ? shown : null;
  const dock = !!props.pinned;
  const resize = (height: number) => {
    const limit = Math.max(130, (stage.parentElement?.clientHeight ?? 580) * .5);
    pictureHeight = Math.min(Math.max(130, height), limit);
    stage.style.height = pictureHeight + "px";
  };
  const drawing = shown.kind === "drawing" ? shown : null;
  const toggle = () => {
    props.onClose();
    if (dock) setZoomed(shown);
    else pinPreview(shown);
  };
  const motion = window.matchMedia("(prefers-reduced-motion: no-preference)");
  let transition: Animation | undefined;
  let closing = false;
  let visible = true;
  // Keep the natural aspect ratio even for square, cropped thumbnails.
  const thumbnail = () => {
    const node = shown.origin?.node.deref();
    if (!node?.isConnected || !visible) return;
    const small = node.getBoundingClientRect();
    if (!small.width || !small.height || small.right <= 0 || small.bottom <= 0 ||
      small.left >= innerWidth || small.top >= innerHeight) return;
    const box = body.getBoundingClientRect();
    if (!box.width || !box.height) return;
    const factor = Math.max(small.width / box.width, small.height / box.height);
    const x = small.left - box.left + (small.width - box.width) / 2;
    const y = small.top - box.top + (small.height - box.height) / 2;
    const dx = Math.max(0, (box.width - small.width / factor) / 2);
    const dy = Math.max(0, (box.height - small.height / factor) / 2);
    return { transform: `translate(${x}px,${y}px) scale(${factor})`, clipPath: `inset(${dy}px ${dx}px)` };
  };
  const travel = (out: boolean) => {
    const media = body.firstElementChild;
    if (!media || dock || !motion.matches) return;
    const small = thumbnail();
    if (!small) return;
    const large = { transform: "none", clipPath: "inset(0px 0px)" };
    transition = media.animate(out ? [large, small] : [small, large], {
      duration: out ? 200 : 270, easing: "cubic-bezier(.22,.74,.24,1)", fill: out ? "forwards" : "backwards",
    });
  };
  const dismiss = () => {
    if (closing) return;
    // A late page of pictures must not replace the closing preview.
    gallery?.pending?.abort();
    if (dock || !motion.matches) return props.onClose();
    closing = true;
    // Keep the backdrop intercepting taps while the controls fade out.
    stage.addEventListener("click", (event) => event.stopPropagation(), true);
    if (transition?.playState === "running") {
      // Hold the thumbnail if a quick dismissal reverses before the backdrop fades.
      transition.effect?.updateTiming({ fill: "both" });
      transition.playbackRate = -1.4;
    } else travel(true);
    const fade = stage.animate([{ opacity: 1 }, { opacity: 0 }], {
      duration: transition ? 200 : 120, easing: "ease-in", fill: "forwards",
    });
    fade.onfinish = () => { if (stage.isConnected) props.onClose(); };
  };
  const slide = gallery?.slides[gallery.index];
  const picture = slide && "path" in slide ? slide : null;
  const label = slide?.label || (picture ? baseName(picture.path) : "");
  const name = picture ? picture.name || baseName(picture.path) : label;
  // A pending upload can disappear from the editor while its window is
  // still open. Give this reader an independent lifetime.
  const blob = slide && "url" in slide && slide.blob;
  const local = blob ? { blob, url: URL.createObjectURL(blob) } : undefined;
  if (local) onCleanup(() => URL.revokeObjectURL(local.url));
  const openFile = () => {
    if (!gallery || !picture) return;
    const { path } = picture;
    const siblings = page()!.slides.filter((entry) => "path" in entry);
    view({ kind: "file", sessionId: gallery.sessionId, path, name, siblings });
  };
  const [choosing, choose] = createSignal(false);
  const collect = () => {
    if (!gallery || !picture) return;
    const title = label.replace(/[\[\]\r\n]/g, " ");
    const text = "![" + title + "](<" + encodeURI(picture.path).replaceAll("%5C", "/") + ">)";
    props.onClose();
    hideViewer();
    select(gallery.sessionId);
    openNote(gallery.sessionId, undefined, { text });
  };
  const [broken, setBroken] = createSignal(false);
  const file = () => gallery && picture ? fileOf(gallery.sessionId, picture.path) : null;
  const loaded = () => {
    const current = file();
    return current?.status === "ready" ? current.file : undefined;
  };
  const source = () => {
    if (slide && "url" in slide) return local?.url ?? slide.url;
    return loaded()?.url;
  };
  const message = () => {
    const state = file();
    if (state?.status === "loading") return t.item.imageLoading;
    if (state?.status === "ready" && !state.file.url) return t.viewer.tooLarge;
    return t.zoom.failed;
  };
  const page = createMemo<{ slides: Slide[]; index: number } | null>(() => {
    const all = gallery?.expanded?.();
    const index = all && picture ? all.findIndex((file) => file.path === picture.path) : -1;
    return all && index >= 0 ? { slides: all, index } : gallery;
  });
  const count = () => page()?.slides.length ?? 0;
  const index = () => page()?.index ?? 0;
  const several = () => count() > 1;
  const step = (by: number) => {
    const at = index() + by;
    const slides = page()?.slides;
    if (closing || !gallery || !slides?.[at]) return;
    const next = { ...gallery, slides, index: at, origin: undefined, paged: true };
    if (dock) setPinnedPreview(next);
    else setZoomed(next);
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

  const layout = () => {
    const room = window.visualViewport;
    if (dock || !room) return;
    Object.assign(stage.style, {
      left: room.offsetLeft + "px", top: room.offsetTop + "px",
      width: room.width + "px", height: room.height + "px",
    });
  };
  let top = 0, bottom = 0;
  const draw = () => {
    // Leave a reachable edge between the controls, even after a large pan.
    const visible = Math.min(36, width * scale, height * scale);
    x = Math.min(stage.clientWidth - visible, Math.max(visible - width * scale, x));
    y = Math.min(bottom - visible, Math.max(top + visible - height * scale, y));
    body.style.width = width * scale + "px";
    body.style.height = height * scale + "px";
    body.style.transform = `translate(${x}px, ${y}px)`;
    setPercent(Math.max(1, Math.round(scale * 100)));
  };
  const fit = () => {
    if (!width) return;
    const room = stage.clientWidth;
    const head = stage.querySelector<HTMLElement>(".zoom-head")!;
    const side = head.offsetLeft > 0 ? head.offsetWidth + 6 : 0;
    const inset = dock ? 10 : Math.min(80, Math.max(14, room * .055));
    top = side ? 0 : head.offsetHeight;
    bottom = stage.querySelector<HTMLElement>(".zoom-bar")!.offsetTop || stage.clientHeight - 16;
    whole = Math.max(.001, Math.min((room - side - 2 * inset) / width, (bottom - top - (dock ? 8 : 24)) / height,
      gallery ? 1 : 3));
    scale = whole;
    x = Math.min((room - width * scale) / 2, room - side - inset - width * scale);
    y = (top + bottom - height * scale) / 2;
    draw();
  };
  /** Changes the size by `factor`, the point at (`px`, `py`) staying put. */
  const zoomAt = (px: number, py: number, factor: number) => {
    if (!width) return;
    const rect = stage.getBoundingClientRect();
    px -= rect.left;
    py -= rect.top;
    const next = Math.min(Math.max(scale * factor, Math.min(whole, 1) / 2), Math.max(8, whole * 4));
    x = px - ((px - x) * next) / scale;
    y = py - ((py - y) * next) / scale;
    scale = next;
    draw();
  };
  const zoomMiddle = (factor: number) => {
    const room = stage.getBoundingClientRect();
    zoomAt(room.left + room.width / 2, room.top + (top + bottom) / 2, factor);
  };
  const measured = (w: number, h: number) => {
    if (!(w > 0 && h > 0)) return;
    width = w;
    height = h;
    layout();
    fit();
    if (shown.origin && !shown.origin.opened && !closing) {
      shown.origin.opened = true;
      travel(false);
    }
    body.classList.add("ready");
  };

  const fingers = new Map<number, { x: number; y: number }>();
  let swipe: { x: number; y: number } | null = null;
  let dragged = false;
  let startX = 0, startY = 0;
  // Where the press began. The stage captures the pointer, so the click
  // that follows names the stage whatever lies under it.
  let beside = false;
  const spread = () => {
    const [a, b] = [...fingers.values()];
    return { gap: Math.hypot(a.x - b.x, a.y - b.y), x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  };
  const onDown = (event: PointerEvent) => {
    if (choosing() || closing) return;
    if ((event.target as Element).closest("button, .zoom-head, .zoom-bar")) return;
    if (event.target !== stage) transition?.cancel();
    stage.focus({ preventScroll: true });
    swipe = several() && !fingers.size && event.pointerType === "touch" && scale <= whole
      ? { x: event.clientX, y: event.clientY } : null;
    if (fingers.size === 0) {
      startX = event.clientX;
      startY = event.clientY;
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
    if (!dragged) dragged = Math.hypot(event.clientX - startX, event.clientY - startY) > 5;
    if (swipe) return;
    if (before) {
      const after = spread();
      x += after.x - before.x;
      y += after.y - before.y;
      zoomAt(after.x, after.y, after.gap / Math.max(before.gap, 1));
      dragged = true;
    } else if (fingers.size === 1) {
      x += event.clientX - was.x;
      y += event.clientY - was.y;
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
    if (choosing() || closing) return;
    transition?.cancel();
    // A pinch on a trackpad arrives as a wheel with Ctrl held, in small steps.
    zoomAt(event.clientX, event.clientY, Math.exp(-event.deltaY * (event.ctrlKey ? 0.01 : 0.0015)));
  };
  const onTwice = (event: MouseEvent) => {
    if (choosing()) return;
    if ((event.target as Element).closest("button, .zoom-head, .zoom-bar")) return;
    if (Math.abs(scale - whole) > 0.01) fit();
    else zoomAt(event.clientX, event.clientY, Math.max(1 / whole, 2));
  };

  onSettled(() => {
    const opener = document.activeElement;
    const unregister = !dock ? previewLayer(dismiss) : undefined;
    const source = !dock && motion.matches && shown.origin?.node.deref();
    const visibility = source && new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; });
    if (source && visibility) visibility.observe(source);
    if (dock) stage.style.height = pictureHeight + "px";
    else stage.focus({ preventScroll: true });
    layout();
    if (shown.kind === "drawing") {
      const box = body.querySelector("svg")?.viewBox.baseVal;
      measured(box?.width ?? 0, box?.height ?? 0);
    }
    // Before any dialog under the picture hears of the key.
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229 || closing) return;
      if (dock && (!stage.contains(document.activeElement) || event.key === "Tab")) return;
      if (event.key === "Escape") choosing() ? choose(false) : dismiss();
      else if (event.key === "Tab") {
        const controls = [...stage.querySelectorAll<HTMLElement>("button:enabled, a[href], textarea")]
          .filter((item) => item.offsetWidth && getComputedStyle(item).visibility === "visible");
        const focused = controls.findIndex((button) => button === document.activeElement);
        const next = focused < 0 ? (event.shiftKey ? -1 : 0) : focused + (event.shiftKey ? -1 : 1);
        controls.at(next % controls.length)?.focus();
      } else if (choosing() || event.altKey || event.metaKey || event.ctrlKey) return;
      else if (several() && event.key === "ArrowLeft") step(-1);
      else if (several() && event.key === "ArrowRight") step(1);
      else if (event.key === "+" || event.key === "=") zoomMiddle(1.25);
      else if (event.key === "-") zoomMiddle(0.8);
      else if (event.key === "0") fit();
      else return;
      event.stopPropagation();
      event.preventDefault();
    };
    const onResize = () => {
      layout();
      if (width) fit();
    };
    const observer = new ResizeObserver(onResize);
    observer.observe(stage);
    window.visualViewport?.addEventListener("resize", onResize);
    window.visualViewport?.addEventListener("scroll", onResize);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", onResize);
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      if (visibility) visibility.disconnect();
      unregister?.();
      transition?.cancel();
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", onResize);
      window.visualViewport?.removeEventListener("resize", onResize);
      window.visualViewport?.removeEventListener("scroll", onResize);
      stage.removeEventListener("wheel", onWheel);
      observer.disconnect();
      if (dock) return;
      if (opener instanceof HTMLElement && opener.isConnected && !opener.closest(".zoom")) {
        opener.focus({ preventScroll: true });
      }
    };
  });

  return (
    <div
      class={{ zoom: true, "picture-dock": dock, "zoom-enter": !dock && !gallery?.paged }}
      ref={stage}
      role={dock ? "region" : "dialog"}
      tabindex={-1}
      aria-modal={dock ? undefined : "true"}
      aria-label={t.zoom.title}
      onPointerDown={onDown}
      onPointerMove={onMove}
      onPointerUp={onUp}
      onPointerCancel={onUp}
      onLostPointerCapture={onUp}
      onDblClick={onTwice}
      onClick={(event) => !dock && !choosing() && event.target === stage && beside && !dragged && dismiss()}
    >
      <Show when={gallery} fallback={<div class="zoom-body" ref={body} innerHTML={drawing?.svg ?? ""} />}>
        <div class="zoom-body" ref={body}>
          <Show when={source()} keyed>{(url) => (
            <img src={url} alt={label} draggable={false} onError={() => setBroken(true)}
              onLoad={(event) => {
                const img = event.currentTarget;
                const ready = () => {
                  if (closing || !img.isConnected || !body.contains(img)) return;
                  setBroken(false);
                  measured(img.naturalWidth, img.naturalHeight);
                };
                void img.decode().then(ready, ready);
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
      </Show>
      <header class="zoom-head">
        <div class="zoom-title" title={label}>{drawing ? t.zoom.diagram : label}</div>
        <Show when={drawing}>
          <CopyMessage compact label={t.zoom.copy} text={() => drawing?.source ?? ""} />
        </Show>
        <Show when={gallery?.sessionId && selected() === gallery.sessionId && !!source() && !broken()}>
          <IconButton icon="crop" label={t.zoom.crop} on={choosing()}
            onClick={() => { transition?.cancel(); choose(!choosing()); }} />
          <Show when={picture}><IconButton icon="note" label={t.thread.add} onClick={collect} /></Show>
        </Show>
        <Show when={picture}>
          <IconButton icon="folder" label={t.zoom.file} onClick={() => { openFile(); props.onClose(); }} />
        </Show>
        <Download file={local ?? loaded()} name={name} />
        <Show when={shown.sessionId}>
          <IconButton icon="pin" on={dock} label={dock ? t.zoom.unpin : t.zoom.pin}
            disabled={choosing() || (!dock && !!gallery && (!source() || broken()))} onClick={toggle} />
        </Show>
        <IconButton icon="close" label={t.common.close} onClick={dismiss} />
      </header>
      <Show when={gallery && choosing() && source() && !broken()}>
        <ImageSelection image={() => body.querySelector("img")!} id={shown.sessionId}
          cancel={() => choose(false)} done={props.onClose} />
      </Show>
      <Show when={dock}>
        <button type="button" class="picture-resize" aria-label={t.zoom.height}
          onPointerDown={(event) => {
            event.stopPropagation();
            const bar = event.currentTarget;
            const top = stage.getBoundingClientRect().top;
            const clear = () => { bar.onpointermove = null; };
            if (!captureDrag(bar, event, clear)) return;
            bar.onlostpointercapture = clear;
            bar.onpointermove = (move) => resize(move.clientY - top);
          }}
          onKeyDown={(event) => {
            if (!["ArrowUp", "ArrowDown"].includes(event.key)) return;
            event.preventDefault();
            resize(stage.offsetHeight + (event.key === "ArrowUp" ? -24 : 24));
          }}
          onDblClick={() => resize(290)} />
      </Show>
      <div class="zoom-bar" style={{ visibility: choosing() ? "hidden" : undefined }}>
        <Show when={several()}>
          <IconButton icon="back" label={t.zoom.previous} disabled={index() === 0} onClick={() => step(-1)} />
          <span class="zoom-count">{index() + 1} / {count()}</span>
          <IconButton icon="chevron" label={t.zoom.next} disabled={index() === count() - 1} onClick={() => step(1)} />
          <span class="zoom-split" aria-hidden="true" />
        </Show>
        <button type="button" title={t.zoom.smaller} aria-label={t.zoom.smaller} onClick={() => zoomMiddle(0.8)}>
          <Icon name="minus" />
        </button>
        <button type="button" class="zoom-figure" title={t.zoom.whole}
          aria-label={`${t.zoom.whole} · ${percent()}%`} onClick={fit}>
          {percent()}%
        </button>
        <button type="button" title={t.zoom.larger} aria-label={t.zoom.larger} onClick={() => zoomMiddle(1.25)}>
          <Icon name="plus" />
        </button>
      </div>
    </div>
  );
}
