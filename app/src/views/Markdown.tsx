// Markdown from an agent or from a file on its machine, with what a click
// inside it does.

import { createMemo } from "solid-js";
import type { JSX } from "@solidjs/web";

import { openExternal, proseAction, renderMarkdown, type ImageState } from "../lib/markdown";
import { placeOf } from "../lib/paths";
import { fileOf } from "../state/files";
import { setZoomed, view } from "../state/ui";

function imageState(sessionId: string, path: string): ImageState {
  const state = fileOf(sessionId, path);
  return state.status === "ready" ? { status: "ready", url: state.file.url } : state;
}

export function Markdown(props: { text: string; final: boolean; sessionId: string }): JSX.Element {
  const html = createMemo(() =>
    renderMarkdown(props.text, { final: props.final, image: (path) => imageState(props.sessionId, path) }),
  );
  const onClick = (event: MouseEvent) => {
    const action = proseAction(event);
    if (action?.kind === "copy") navigator.clipboard?.writeText(action.text).catch(() => {});
    else if (action?.kind === "file") view({ kind: "file", sessionId: props.sessionId, ...placeOf(action.path) });
    else if (action?.kind === "link") openExternal(action.href);
    else if (action?.kind === "image" || action?.kind === "drawing") setZoomed(action);
  };
  return <div class={{ md: true, streaming: !props.final }} innerHTML={html()} onClick={onClick} />;
}
