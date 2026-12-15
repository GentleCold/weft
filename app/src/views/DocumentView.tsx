import { createEffect, createSignal, For, onSettled, Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import { openDocument, type Reader } from "../lib/documents";
import { t } from "../strings";
import { IconButton } from "./ui";
import "../styles/documents.css";

export function DocumentView(props: { blob: Blob; suffix: string; active: boolean }): JSX.Element {
  let area!: HTMLDivElement;
  const [reader, setReader] = createSignal<Reader>();
  const [problem, setProblem] = createSignal(false);
  const [busy, setBusy] = createSignal(true);
  const [page, setPage] = createSignal(0);
  const [sheet, setSheet] = createSignal(0);
  const [width, setWidth] = createSignal(0);
  const [scale, setScale] = createSignal(1);
  const current = () => reader()?.sheets?.[sheet()];
  const count = () => current()?.pages ?? reader()?.pages ?? 1;
  const resize = () => props.suffix === "pdf" || props.suffix === "pptx";
  const step = (n: number) => setPage(Math.min(count() - 1, Math.max(0, n)));
  let position = { top: 0, left: 0, page: 0, sheet: 0 };

  onSettled(() => {
    let timer = 0;
    const watcher = new ResizeObserver(() => {
      clearTimeout(timer);
      if (area.clientWidth) timer = window.setTimeout(() => setWidth(area.clientWidth), 100);
    });
    watcher.observe(area);
    return () => { watcher.disconnect(); clearTimeout(timer); };
  });
  // A hidden tab keeps the position, never a worker, decoded images or a canvas.
  createEffect(() => props.active, (active) => {
    if (!active) return;
    const job = new AbortController();
    let opened: Reader | undefined;
    setBusy(true);
    setProblem(false);
    openDocument(props.blob, props.suffix, job.signal).then((value) => {
      if (job.signal.aborted) return value.close?.();
      opened = value;
      setReader(value);
    }, () => {
      if (!job.signal.aborted) { setProblem(true); setBusy(false); }
    });
    return () => {
      job.abort();
      opened?.close?.();
      setReader(undefined);
      area.replaceChildren();
    };
  });
  createEffect(() => [reader(), page(), sheet(), resize() ? width() * scale() : 1] as const,
    ([book, index, tab, size]) => {
      if (!book || !size) return;
      const task = new AbortController();
      const signal = task.signal;
      setBusy(true);
      setProblem(false);
      book.render(index, tab, Math.max(120, Math.floor(size - 24)), signal).then((node) => {
        if (signal.aborted) return;
        if (props.suffix === "pptx") node.style.width = Math.floor(size - 24) + "px";
        area.replaceChildren(node);
        if (position.page === index && position.sheet === tab) area.scrollTo(position);
        else area.scrollTo(0, 0);
        setBusy(false);
      }, () => {
        if (signal.aborted) return;
        area.replaceChildren();
        setProblem(true);
        setBusy(false);
      });
      return () => task.abort();
    });
  return <section class="document-view">
    <div class="document-controls">
      <small>{props.suffix === "html" || props.suffix === "htm" ? t.viewer.staticHtml :
        props.suffix === "pptx" || props.suffix === "docx" ? t.viewer.office : t.viewer.readOnly}</small>
      <Show when={count() > 1}>
        <IconButton icon="back" label={t.viewer.previous} disabled={!page()} onClick={() => step(page() - 1)} />
        <input aria-label={t.viewer.page} type="text" inputmode="numeric" value={String(page() + 1)}
          onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }}
          onBlur={(e) => {
            const value = Number(e.currentTarget.value) - 1;
            if (Number.isInteger(value) && value >= 0 && value < count()) step(value);
            else e.currentTarget.value = String(page() + 1);
          }} />
        <span>/ {count()}</span>
        <IconButton icon="chevron" label={t.viewer.next} disabled={page() + 1 >= count()} onClick={() => step(page() + 1)} />
      </Show>
      <Show when={resize()}>
        <IconButton icon="minus" label={t.zoom.smaller} disabled={scale() <= .5} onClick={() => setScale(scale() - .25)} />
        <button type="button" aria-label={t.viewer.fit} title={t.viewer.fit} onClick={() => setScale(1)}>{scale() * 100}%</button>
        <IconButton icon="plus" label={t.zoom.larger} disabled={scale() >= 3} onClick={() => setScale(scale() + .25)} />
      </Show>
    </div>
    <Show when={reader()?.sheets}>
      {(tabs) => <nav class="document-tabs" aria-label={t.viewer.sheets}>
        <For each={tabs()}>{(item, i) =>
          <button type="button" aria-pressed={i() === sheet() ? "true" : "false"}
            onClick={() => { setSheet(i()); setPage(0); }}>{item.name}</button>
        }</For>
      </nav>}
    </Show>
    <Show when={current()?.partial}><small class="hint">{t.viewer.partial}</small></Show>
    <Show when={problem()}><p class="hint problem" role="status">{t.viewer.previewFailed}</p></Show>
    <div class="document-area" ref={area} aria-busy={busy() ? "true" : "false"}
      onScroll={() => { position = { left: area.scrollLeft, top: area.scrollTop, page: page(), sheet: sheet() }; }} />
    <Show when={busy()}><span class="document-loading" role="status">{t.chat.loading}</span></Show>
  </section>;
}
