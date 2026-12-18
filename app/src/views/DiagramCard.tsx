// A diagram belongs to its message. Keep only the Markdown source in the
// thread. Previews share the prose renderer and never request a daemon file.
import { createEffect, createMemo, createSignal, Show } from "solid-js";

import type { SharedDiagram } from "../lib/changes";
import { renderDiagram } from "../lib/markdown";
import { diagramPinned, panelOver, seek, showDiagram, showPanel } from "../state/ui";
import { t } from "../strings";
import { Download } from "./Download";
import { CopyMessage, IconButton } from "./ui";
import { previewVisibility } from "./visibility";

export function DiagramCard(props: {
  sessionId: string;
  figure: SharedDiagram;
  selected?: boolean;
  onSelect: () => void;
}) {
  const preview = previewVisibility();
  const visible = createMemo(() => preview.visible() && props.figure.source);
  const [svg, ready] = createSignal<string | undefined>(() => { visible(); return undefined; });
  const file = createMemo(() => {
    const source = visible();
    if (!source) return;
    const blob = new Blob([source], { type: "text/plain;charset=utf-8" });
    return { blob, url: URL.createObjectURL(blob) };
  });
  createEffect(file, (download) => download && (() => URL.revokeObjectURL(download.url)));
  createEffect(visible, (source) => {
    if (!source) return;
    let active = true;
    void renderDiagram(source, () => active).then((value) => {
      if (active) ready(value);
    });
    return () => { active = false; };
  });
  const locate = () => {
    if (panelOver()) showPanel(null);
    seek(props.sessionId, props.figure.message);
  };
  const open = (pin: boolean, origin?: Element | null) => {
    const image = svg();
    if (!image) return locate();
    showDiagram(props.sessionId, props.figure.source, image, pin, origin);
  };
  const title = () => props.figure.title || props.figure.name;
  const pinned = () => diagramPinned(props.sessionId, props.figure.source);
  const choosing = () => props.selected !== undefined;
  return <article class="diagram-card" ref={preview.ref}>
    <button type="button" class="diagram-preview"
      aria-pressed={choosing() ? props.selected ? "true" : "false" : undefined}
      onClick={(event) => choosing() ? props.onSelect() : open(false, event.currentTarget.querySelector("svg"))}
      title={title()}
      aria-label={choosing() ? title() : `${svg() ? t.zoom.expand : t.panel.diagramSource} · ${title()}`}>
      <Show when={svg()} fallback={<span>{svg() === "" ? t.panel.diagramFallback : t.item.diagramDrawing}</span>}>
        {(image) => <span inert aria-hidden="true" innerHTML={image()} />}
      </Show>
    </button>
    <Show when={!choosing()} fallback={<div class="diagram-caption">{title()}</div>}>
      <div class="diagram-actions">
        <button class="diagram-origin" type="button" title={t.panel.diagramSource} onClick={locate}>{title()}</button>
        <CopyMessage compact label={t.zoom.copy} text={() => props.figure.source} />
        <Download file={file()} name={props.figure.name} />
        <IconButton icon="pin" disabled={!svg()} on={pinned()}
          label={pinned() ? t.zoom.unpin : t.zoom.pin} onClick={() => open(true)} />
      </div>
    </Show>
  </article>;
}
