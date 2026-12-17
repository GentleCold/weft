// A picture or a diagram, looked at closely over everything else: dragged to
// move it, pinched or scrolled to change its size, tapped twice to switch
// between the whole of it and its real size.

import { createSignal, onCleanup, onSettled, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { captureDrag } from "../lib/drag";

import { Download } from "./Download";
import { baseName } from "../lib/paths";
import { fileOf, reloadFile } from "../state/files";
import { openNote } from "../state/thread";
import { ImageSelection } from "./ImageSelection";
import { hideViewer, select, selected, setFloating, setZoomed, showPane, view, type Zoomed } from "../state/ui";
import { t } from "../strings";
import { CopyMessage, Icon, IconButton } from "./ui";

let pictureHeight = 290;
export function Zoom(props: { zoomed: Zoomed; floating?: boolean; onClose: () => void }): JSX.Element {
  let stage!: HTMLDivElement;
  let body!: HTMLDivElement;
  const shown = untrack(() => props.zoomed);
  const gallery = shown.kind === "image" ? shown : null;
  const dock = !!(gallery && props.floating);
  const resize = (height: number) => {
    const limit = Math.max(130, (stage.parentElement?.clientHeight ?? 580) * .5);
    pictureHeight = Math.min(Math.max(130, height), limit);
    stage.style.height = pictureHeight + "px";
  };
  const drawing = shown.kind === "drawing" ? shown : null;
  const viewport = () => {
    const rect = window.visualViewport;
    return { x: rect?.offsetLeft ?? 0, y: rect?.offsetTop ?? 0,
      width: rect?.width ?? window.innerWidth, height: rect?.height ?? window.innerHeight };
  };
  const moveTo = (x: number, y: number) => {
    const room = viewport();
    const right = room.x + room.width - stage.offsetWidth - 8;
    const bottom = room.y + room.height - stage.offsetHeight - 8;
    stage.style.left = Math.max(room.x + 8, Math.min(x, right)) + "px";
    stage.style.top = Math.max(room.y + 8, Math.min(y, bottom)) + "px";
  };
  const position = () => ({ x: stage.offsetLeft, y: stage.offsetTop });
  const toggle = () => {
    props.onClose();
    if (props.floating) setZoomed({ ...shown, position: undefined });
    else if (gallery) {
      if (!selected() && gallery.sessionId) select(gallery.sessionId);
      else showPane(selected());
      setFloating(gallery);
    } else setFloating({ ...shown, position: position() });
  };
  const drag = (event: PointerEvent) => {
    if (dock || (event.target as Element).closest("button, a")) return;
    const handle = event.currentTarget as HTMLElement;
    const left = event.clientX - stage.offsetLeft, top = event.clientY - stage.offsetTop;
    const clear = () => { handle.onpointermove = null; };
    if (!captureDrag(handle, event, clear)) return;
    moved = true;
    handle.onlostpointercapture = clear;
    handle.onpointermove = (move) => moveTo(move.clientX - left, move.clientY - top);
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
    const siblings = gallery.slides.filter((entry) => "path" in entry);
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
  const count = gallery?.slides.length ?? 0;
  const index = gallery?.index ?? 0;
  const several = count > 1;
  const step = (by: number) => {
    if (!gallery?.slides[index + by]) return;
    const next = { ...gallery, index: index + by, position: undefined };
    if (props.floating) setFloating(next);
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

  let moved = false;
  const layout = () => {
    if (dock) return;
    const room = viewport();
    const pin = props.floating;
    const maxWidth = room.width - (pin ? 16 : 28);
    const maxHeight = room.height - (pin ? 16 : 36);
    stage.style.maxWidth = Math.max(1, maxWidth) + "px";
    stage.style.maxHeight = Math.max(1, maxHeight) + "px";
    if (gallery && width) {
      const w = Math.min(maxWidth, room.width * .86);
      const h = Math.min(maxHeight, room.height * .82);
      const factor = Math.max(.001, Math.min(1, (w - 32) / width, (h - 120) / height));
      stage.style.width = Math.max(300, width * factor + 32) + "px";
      stage.style.height = Math.max(200, height * factor + 120) + "px";
    }
    const x = room.x + (pin ? room.width - stage.offsetWidth - 20 : (room.width - stage.offsetWidth) / 2);
    const y = room.y + (pin ? 52 : (room.height - stage.offsetHeight) / 2);
    moveTo(moved ? stage.offsetLeft : shown.position?.x ?? x, moved ? stage.offsetTop : shown.position?.y ?? y);
  };
  const draw = () => {
    // Leave a reachable edge when a pan or pinch would lose the image.
    const visible = Math.min(36, width * scale, height * scale);
    x = Math.min(stage.clientWidth - visible, Math.max(visible - width * scale, x));
    y = Math.min(stage.clientHeight - 52 - visible, Math.max(46 + visible - height * scale, y));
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
    const inset = gallery ? 14 : Math.min(64, Math.max(20, room.width * 0.05));
    const top = stage.querySelector<HTMLElement>(".zoom-head")?.offsetHeight ?? 0;
    const bottom = stage.querySelector<HTMLElement>(".zoom-bar")!.offsetTop || room.height - 12;
    whole = Math.max(0.001, Math.min((room.width - 2 * inset) / width, (bottom - top - 24) / height, most));
    scale = whole;
    x = (room.width - width * scale) / 2;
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
    zoomAt(room.left + room.width / 2, room.top + room.height / 2, factor);
  };
  const measured = (w: number, h: number) => {
    if (!(w > 0 && h > 0)) return;
    width = w;
    height = h;
    layout();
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
    if (choosing()) return;
    if ((event.target as Element).closest("button, .zoom-head, .zoom-bar")) return;
    stage.focus({ preventScroll: true });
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
    if (choosing()) return;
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
    if (dock) stage.style.height = pictureHeight + "px";
    if (!props.floating || !dock && shown.position) stage.focus({ preventScroll: true });
    layout();
    if (shown.kind === "drawing") {
      const box = body.querySelector("svg")?.viewBox.baseVal;
      measured(box?.width ?? 0, box?.height ?? 0);
    }
    // Before any dialog under the picture hears of the key.
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (props.floating && (!stage.contains(document.activeElement) || event.key === "Tab")) return;
      if (event.key === "Escape") choosing() ? choose(false) : props.onClose();
      else if (event.key === "Tab") {
        const controls = [...stage.querySelectorAll<HTMLElement>("button:enabled, a[href]")];
        const focused = controls.findIndex((button) => button === document.activeElement);
        const next = focused < 0 ? (event.shiftKey ? -1 : 0) : focused + (event.shiftKey ? -1 : 1);
        controls.at(next % controls.length)?.focus();
      } else if (choosing() || event.altKey || event.metaKey || event.ctrlKey) return;
      else if (several && event.key === "ArrowLeft") step(-1);
      else if (several && event.key === "ArrowRight") step(1);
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
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", onResize);
      window.visualViewport?.removeEventListener("resize", onResize);
      window.visualViewport?.removeEventListener("scroll", onResize);
      stage.removeEventListener("wheel", onWheel);
      observer.disconnect();
      if (props.floating) return;
      if (opener instanceof HTMLElement && opener.isConnected && !opener.closest(".zoom")) {
        opener.focus({ preventScroll: true });
      }
    };
  });

  return (
    <>
    <Show when={!props.floating}><div class="zoom-backdrop" onClick={props.onClose} /></Show>
    <div
      class={{ zoom: true, "diagram-window": !!drawing, floating: !!props.floating && !dock, "picture-dock": dock }}
      ref={stage}
      role={dock ? "region" : "dialog"}
      tabindex={-1}
      aria-modal={props.floating ? undefined : "true"}
      aria-label={t.zoom.title}
      onPointerDown={onDown}
      onPointerMove={onMove}
      onPointerUp={onUp}
      onPointerCancel={onUp}
      onLostPointerCapture={onUp}
      onDblClick={onTwice}
      onClick={(event) => !props.floating && !choosing() && !drawing &&
        event.target === stage && beside && !dragged && props.onClose()}
    >
      <Show
        when={gallery}
        fallback={<>
          <div class="zoom-body" ref={body} innerHTML={drawing?.svg ?? ""} />
          <header class="zoom-head" title={t.zoom.move} onPointerDown={drag}>
            <Icon name="grip" />
            <div class="zoom-title">{t.zoom.diagram}</div>
            <CopyMessage compact label={t.zoom.copy} text={() => drawing?.source ?? ""} />
            <IconButton icon="pin" on={props.floating ?? false} label={props.floating ? t.zoom.detach : t.zoom.float}
              onClick={toggle} />
            <IconButton icon="close" label={t.common.close} onClick={props.onClose} />
          </header>
        </>}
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
        <header class="zoom-head" title={dock ? undefined : t.zoom.move} onPointerDown={drag}>
          <Show when={!dock}><Icon name="grip" /></Show>
          <Show when={several}><small>{index + 1} / {count}</small></Show>
          <div class="zoom-title">
            <span title={label}>{label}</span>
          </div>
          <Show when={gallery?.sessionId && selected() === gallery.sessionId && !!source() && !broken()}>
            <IconButton icon="crop" label={t.zoom.crop} on={choosing()} onClick={() => choose(!choosing())} />
            <Show when={picture}><IconButton icon="note" label={t.thread.add} onClick={collect} /></Show>
          </Show>
          <Download file={local ?? loaded()} name={name} />
          <Show when={gallery?.sessionId}>
            <IconButton icon="pin" on={!!props.floating} label={dock ? t.zoom.unpin : t.zoom.pin}
              disabled={choosing() || !props.floating && (!source() || broken())} onClick={toggle} />
          </Show>
          <IconButton icon="close" label={t.common.close} onClick={props.onClose} />
        </header>
      </Show>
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
      </div>
    </div>
    </>
  );
}
