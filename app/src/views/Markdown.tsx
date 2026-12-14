// Markdown from an agent or from a file on its machine, with what a click
// inside it does.

import { createRenderEffect } from "solid-js";
import type { JSX } from "@solidjs/web";

import { blockRenderer, openExternal, proseAction, type ImageState } from "../lib/markdown";
import { placeOf } from "../lib/paths";
import { fileOf } from "../state/files";
import { showPicture } from "../state/pictures";
import { setZoomed, view } from "../state/ui";

function imageState(sessionId: string, path: string): ImageState {
  const state = fileOf(sessionId, path);
  return state.status === "ready" ? { status: "ready", url: state.file.url } : state;
}

interface Shown {
  html: string;
  nodes: ChildNode[];
}

const scratch = document.createElement("template");

function show(host: HTMLElement, shown: Shown[], blocks: string[]): void {
  for (let at = 0; at < blocks.length; at++) {
    if (shown[at]?.html === blocks[at]) continue;
    let next: ChildNode | null = null;
    for (let after = at + 1; after < shown.length && !next; after++) next = shown[after].nodes[0] ?? null;
    for (const node of shown[at]?.nodes ?? []) node.remove();
    scratch.innerHTML = blocks[at];
    const nodes = [...scratch.content.childNodes];
    host.insertBefore(scratch.content, next);
    shown[at] = { html: blocks[at], nodes };
  }
  for (const gone of shown.splice(blocks.length)) for (const node of gone.nodes) node.remove();
}

export function Markdown(props: { text: string; final: boolean; sessionId: string }): JSX.Element {
  const render = blockRenderer();
  const onClick = (event: MouseEvent) => {
    const action = proseAction(event);
    if (action?.kind === "copy") navigator.clipboard?.writeText(action.text).catch(() => {});
    else if (action?.kind === "file") view({ kind: "file", sessionId: props.sessionId, ...placeOf(action.path) });
    else if (action?.kind === "link") openExternal(action.href);
    else if (action?.kind === "drawing") setZoomed(action);
    else if (action?.kind === "image") {
      const siblings = host.closest(".viewer-prose") ? Array.from(host.querySelectorAll<HTMLImageElement>("img.shot"),
        (image) => ({ path: image.dataset.open!, label: image.alt })) : undefined;
      showPicture(props.sessionId, action.path, action.label, siblings);
    }
  };
  const host = (<div class={{ md: true, streaming: !props.final }} onClick={onClick} />) as HTMLDivElement;
  const shown: Shown[] = [];
  createRenderEffect(
    () => render(props.text, { final: props.final, image: (path) => imageState(props.sessionId, path) }),
    (blocks) => show(host, shown, blocks),
  );
  return host;
}
