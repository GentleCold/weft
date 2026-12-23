import { createEffect, createSignal, For, onSettled, Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import { openDocument, type Reader } from "../lib/documents";
import { t } from "../strings";
import { IconButton } from "./ui";
import { pdfStrip } from "./pdfStrip";
import { PageControls } from "./PageControls";
import "../styles/documents.css";

export function DocumentView(props: {
  blob: Blob; suffix: string; active: boolean; running: boolean; run: (live: boolean) => void;
}): JSX.Element {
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
  const pdf = () => props.suffix === "pdf";
  let strip: ReturnType<typeof pdfStrip> | undefined;
  const step = (n: number) => pdf() ? strip?.go(n) : setPage(Math.min(count() - 1, Math.max(0, n)));
  let position = { top: 0, left: 0, page: 0, sheet: 0 };

  onSettled(() => {
    let timer = 0;
    const watcher = new ResizeObserver(() => {
      clearTimeout(timer);
      const next = area.clientWidth;
      if (!next) return;
      if (!width()) setWidth(next);
      else if (width() !== next) timer = window.setTimeout(() => setWidth(next), 100);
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
      if (!job.signal.aborted) { props.run(false); setProblem(true); setBusy(false); }
    });
    return () => {
      job.abort();
      opened?.close?.();
      setReader(undefined);
      area.replaceChildren();
    };
  });
  createEffect(() => [reader(), pdf() ? 0 : page(), sheet(), resize() ? width() * scale() : 1, props.running] as const,
    ([book, index, tab, size, live]) => {
      if (!book || !size) return;
      const pixels = Math.max(120, Math.floor(size - 24));
      if (pdf()) {
        strip ??= pdfStrip(area, setPage);
        setBusy(false);
        return strip.open(book, pixels);
      }
      const task = new AbortController();
      const signal = task.signal;
      setBusy(true);
      setProblem(false);
      const failure = () => {
        if (signal.aborted) return;
        area.replaceChildren();
        setProblem(true);
        setBusy(false);
      };
      const result = live && book.live ? book.live(signal, failure) :
        book.render(index, tab, pixels, signal);
      result.then((node) => {
        if (signal.aborted) return;
        if (props.suffix === "pptx") node.style.width = Math.floor(size - 24) + "px";
        area.replaceChildren(node);
        if (position.page === index && position.sheet === tab) area.scrollTo(position);
        else area.scrollTo(0, 0);
        setBusy(false);
      }, failure);
      return () => task.abort();
    });
  return <section class="document-view">
    <div class="document-controls">
      <Show when={reader()?.live} fallback={
        <small>{props.suffix === "pptx" || props.suffix === "docx" ? t.viewer.office : t.viewer.readOnly}</small>
      }>
        <span class="document-runtime">{props.running ? t.viewer.liveHtml : t.viewer.localHtml}</span>
        <button type="button" class="document-run" onClick={() => props.run(!props.running)}>
          {props.running ? t.viewer.stopHtml : t.viewer.runHtml}
        </button>
      </Show>
      <Show when={count() > 1}>
        <PageControls continuous={pdf()} page={page()} count={count()} step={step} />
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
    <Show when={problem()}><p class="hint problem" role="status">
      {props.running ? t.viewer.liveFailed : t.viewer.previewFailed}
    </p></Show>
    <div class="document-area" ref={area} aria-busy={busy() ? "true" : "false"}
      onScroll={() => { if (!pdf()) position = { left: area.scrollLeft, top: area.scrollTop, page: page(), sheet: sheet() }; }} />
    <Show when={busy()}><span class="document-loading" role="status">{t.chat.loading}</span></Show>
  </section>;
}
