// Markdown from an agent or from a file on its machine, with what a click
// inside it does.

import { writeText } from "../lib/clipboard";
import { createRenderEffect, createSignal, onCleanup } from "solid-js";
import type { JSX } from "@solidjs/web";

import { openExternal } from "../lib/web";
import { drawDiagram, messageRenderer, proseAction, type ImageState } from "../lib/markdown";
import { filePath, placeOf } from "../lib/paths";
import { fileOf } from "../state/files";
import { showPicture } from "../state/pictures";
import { t } from "../strings";
import { diagramPinned, pinnedPreview, showDiagram, view } from "../state/ui";

import { observePreview } from "./visibility";

function imageState(sessionId: string, path: string, visible: boolean): ImageState {
  const state = fileOf(sessionId, path, visible);
  return state.status === "ready" ? { status: "ready", url: state.file.url } : state;
}

interface Shown {
  html: string;
  nodes: ChildNode[];
}

const scratch = document.createElement("template");

// Keep the scroll container and keyboard focus while a fence streams or
// syntax highlighting arrives. The copy button can have temporary feedback.
function refreshCode(root: ChildNode | undefined, fresh: Element | null) {
  if (!(root instanceof HTMLElement) || !root.classList.contains("codeblock") ||
      !fresh?.matches(".codeblock:only-child")) return false;
  const label = ".codeblock-head > span";
  const pre = root.querySelector("pre");
  const code = fresh.querySelector("pre > code");
  if (!pre || !code || !root.querySelector(label)?.isEqualNode(fresh.querySelector(label))) return false;
  pre.replaceChildren(code);
  return true;
}

function show(host: HTMLElement, shown: Shown[], blocks: string[]): void {
  for (let at = 0; at < blocks.length; at++) {
    const current = shown[at];
    if (current?.html === blocks[at]) continue;
    scratch.innerHTML = blocks[at];
    if (current && refreshCode(current.nodes[0], scratch.content.firstElementChild)) {
      current.html = blocks[at];
      continue;
    }
    let next: ChildNode | null = null;
    for (let after = at + 1; after < shown.length && !next; after++) next = shown[after].nodes[0] ?? null;
    for (const node of current?.nodes ?? []) node.remove();
    const nodes = [...scratch.content.childNodes];
    host.insertBefore(scratch.content, next);
    shown[at] = { html: blocks[at], nodes };
  }
  for (const gone of shown.splice(blocks.length)) for (const node of gone.nodes) node.remove();
}

// Desktop WebKit can leave a focused pre stationary on arrow keys.
function scrollCode(event: KeyboardEvent) {
  if (event.defaultPrevented || event.isComposing || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const pre = event.target;
  if (!(pre instanceof HTMLPreElement) || !pre.matches(".codeblock > pre")) return;
  if (pre.scrollWidth <= pre.clientWidth) return;
  event.preventDefault();
  pre.scrollLeft += event.key === "ArrowLeft" ? -40 : 40;
}

export function Markdown(props: {
  text: string; final: boolean; sessionId: string; base?: string | null; passage?: number;
}): JSX.Element {
  const onClick = (event: MouseEvent) => {
    const action = proseAction(event);
    if (action?.kind === "copy") {
      const button = (event.target as Element).closest<HTMLButtonElement>("button");
      if (!button || button.disabled) return;
      button.disabled = true;
      const original = [...button.childNodes];
      button.setAttribute("aria-live", "polite");
      const finish = (ok: boolean) => {
        if (!button.isConnected) return;
        button.textContent = ok ? t.join.copied : t.item.copyFailed;
        button.dataset.result = ok ? "ok" : "error";
        window.setTimeout(() => {
          button.replaceChildren(...original);
          button.disabled = false;
          delete button.dataset.result;
        }, 1600);
      };
      void writeText(action.text).then(() => finish(true), () => finish(false));
    }
    else if (action?.kind === "file" && props.base !== null) {
      const { path, line } = placeOf(action.path);
      view({ kind: "file", sessionId: props.sessionId, path: filePath(props.base, path), line });
    }
    else if (action?.kind === "link") openExternal(action.href);
    else if (action?.kind === "drawing") {
      const svg = (event.target as Element).closest(".diagram")?.querySelector(":scope > svg");
      showDiagram(props.sessionId, action.source, action.svg, action.pin, svg);
    }
    else if (action?.kind === "image" && props.base !== null) {
      const siblings = host.closest(".viewer-prose") ? Array.from(host.querySelectorAll<HTMLImageElement>("img.shot"),
        (image) => ({ path: filePath(props.base ?? undefined, image.dataset.open!), label: image.alt })) : undefined;
      showPicture(props.sessionId, { path: filePath(props.base, action.path), label: action.label },
        event.target as Element, siblings);
    }
  };
  // macOS delivers a Control-click as a context menu, without a click.
  const host = (<div class={{ md: true, streaming: !props.final }} onClick={onClick} onKeyDown={scrollCode}
    onContextMenu={(event) => {
      if (event.ctrlKey && (event.target as Element).closest(".diagram > svg")) onClick(event);
    }} />) as HTMLDivElement;
  const shown: Shown[] = [];
  const [visible, setVisible] = createSignal<Set<string>>();
  const [hasDiagram, markDiagram] = createSignal(false);
  const syncPin = (node: HTMLElement) => {
    const button = node.querySelector<HTMLElement>('.diagram-tools [data-action="pin"]');
    if (!button) return;
    const on = diagramPinned(props.sessionId, node.dataset.source ?? "");
    button.setAttribute("aria-pressed", String(on));
    button.title = on ? t.zoom.unpin : t.zoom.pin;
    button.setAttribute("aria-label", button.title);
  };
  createRenderEffect(
    () => hasDiagram() && pinnedPreview(),
    () => { if (hasDiagram()) host.querySelectorAll<HTMLElement>(".diagram").forEach(syncPin); },
  );
  let previews: ReturnType<typeof watchPreviews> | undefined;
  onCleanup(() => previews?.clear());
  const render = messageRenderer(() => props.text, {
    get final() { return props.final; },
    image: (path) => props.base === null ? { status: "loading" }
      : imageState(props.sessionId, filePath(props.base, path), !!visible()?.has(path)),
  }, props.passage);
  createRenderEffect(
    render,
    ({ blocks, busy }) => {
      show(host, shown, blocks);
      if (busy) host.setAttribute("aria-busy", "true");
      else if (host.hasAttribute("aria-busy")) {
        host.removeAttribute("aria-busy");
        queueMicrotask(() => host.dispatchEvent(new Event("prose-ready", { bubbles: true })));
      }
      if (!previews && !blocks.some((html) => html.includes('class="shot') || html.includes('class="diagram-pending"'))) return;
      (previews ??= watchPreviews(host, setVisible, (node) => {
        markDiagram(true);
        syncPin(node);
      })).update();
    },
  );
  return host;
}

// A streaming block can replace the same placeholder every frame. Keep
// its file reader until the replacement has its first visibility result.
function watchPreviews(host: Element, publish: (paths: Set<string>) => void, ready: (node: HTMLElement) => void) {
  const watched = new Map<Element, () => void>();
  const nearby = new Map<Element, string>();
  let visible = new Set<string>();
  let queued = false;
  let closed = false;
  const refresh = () => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      if (closed) return;
      const next = new Set(nearby.values());
      if (next.size === visible.size && [...next].every((path) => visible.has(path))) return;
      publish(visible = next);
    });
  };
  return {
    update() {
      for (const [node, stop] of watched) if (!host.contains(node)) {
        stop();
        watched.delete(node);
        if (nearby.delete(node)) refresh();
      }
      for (const node of host.querySelectorAll<HTMLElement>(".diagram-pending")) {
        if (watched.has(node)) continue;
        let visible = false;
        const stop = observePreview(node, (near) => {
          visible = near;
          if (near) void drawDiagram(node, () => visible).then(() => {
            if (node.classList.contains("diagram-pending")) return;
            if (node.classList.contains("diagram")) ready(node);
            watched.get(node)?.();
            watched.delete(node);
          });
        });
        watched.set(node, () => { visible = false; stop(); });
      }
      for (const node of host.querySelectorAll<HTMLElement>(".shot-note[data-path], img.shot[data-open]")) {
        if (watched.has(node)) continue;
        const path = node.dataset.path ?? node.dataset.open!;
        if (visible.has(path)) nearby.set(node, path);
        watched.set(node, observePreview(node, (near) => {
          if (near) nearby.set(node, path);
          else if (!nearby.delete(node)) return;
          refresh();
        }));
      }
    },
    clear() {
      closed = true;
      for (const stop of watched.values()) stop();
    },
  };
}
