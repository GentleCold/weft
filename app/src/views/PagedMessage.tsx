// Exceptionally large replies stay on the machine. Never interpret a
// partial Markdown fence, link or HTML element as a complete document.

import { createEffect, createMemo, createSignal, createUniqueId, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { compactBytes } from "../lib/format";
import { createLoad } from "../lib/load";
import { reading } from "../state/reading";
import { query, type ViewItem } from "../state/sessions";
import { t } from "../strings";
import { PageControls } from "./PageControls";
import { BusyDots, CopyMessage, Icon, IconButton } from "./ui";
import "../styles/documents.css";

export function PagedMessage(props: {
  sessionId: string;
  item: ViewItem;
  version: Pick<ViewItem, "id" | "seq" | "ord">;
}): JSX.Element {
  const { id, seq, ord } = props.version;
  const position = reading(props.sessionId);
  const saved = position.source;
  const resume = saved?.id === id && saved.seq === seq ? saved : undefined;
  const bookmark = resume ?? { id, seq, page: 0, top: 0 };
  const [page, setPage] = createSignal<number | undefined>(resume?.page);
  const open = () => page() !== undefined;
  const data = createLoad(async (_, signal) => {
    const index = page()!;
    const result = await query(props.sessionId, { kind: "text_page", id, seq, ord, page: index }, "text_page", signal);
    return { ...result, index };
  });
  // The previous response still supplies the page count during a jump or retry.
  // Only the requested page can supply text, a clipboard action or a read receipt.
  const current = createMemo(() => {
    const result = data.data();
    return result?.index === page() ? result : undefined;
  });
  const failed = () => open() && !current() && !!data.problem();
  const label = () => {
    const loaded = current();
    return loaded ? t.item.originalPage(loaded.index + 1, loaded.pages) : open() ? t.item.original : t.item.excerpt;
  };
  const excerpt = () => {
    const body = props.item.body;
    return "text" in body ? body.text : "";
  };
  const ready = () => {
    const body = props.item.body;
    return !("done" in body) || body.done;
  };
  const region = createUniqueId();
  let toggle!: HTMLButtonElement;
  let area!: HTMLPreElement;
  let excerptTop = 0;
  createEffect(page, (index) => {
    if (index === undefined) {
      if (position.source === bookmark) position.source = undefined;
      area.scrollTop = excerptTop;
      return;
    }
    if (index !== bookmark.page) {
      bookmark.page = index;
      bookmark.top = 0;
    }
    position.source = bookmark;
    if (!untrack(current)) data.reload();
    return data.cancel;
  });
  createEffect(current, (loaded) => {
    if (!loaded) return;
    // A delayed cleanup must only revoke this particular page's marker.
    const end = { id, seq };
    const clear = () => position.sourceEnd[1]((value) => value === end ? undefined : value);
    let restored = false;
    const progress = () => {
      if (current() !== loaded) return;
      if (!area.clientHeight) return clear();
      if (!restored) {
        area.scrollTop = bookmark.top;
        restored = true;
      }
      bookmark.top = area.scrollTop;
      if (loaded.index + 1 !== loaded.pages) return;
      if (bookmark.top + area.clientHeight >= area.scrollHeight - 2) position.sourceEnd[1](end);
      else clear();
    };
    // Wait for layout even when a restored pane starts out hidden.
    const size = new ResizeObserver(progress);
    size.observe(area);
    area.addEventListener("scroll", progress);
    return () => {
      size.disconnect();
      area.removeEventListener("scroll", progress);
      clear();
    };
  });
  return <section class={{ "paged-message": true, expanded: open() }}>
    <div class="document-controls">
      <Show when={ready()}>
        <button ref={toggle} type="button" class="link" aria-controls={region} aria-expanded={open() ? "true" : "false"}
          aria-label={open() ? t.item.collapseOriginal : t.item.readOriginal}
          onClick={() => {
            if (!open()) excerptTop = area.scrollTop;
            setPage(open() ? undefined : bookmark.page);
          }}>
          {open() ? t.item.original : t.item.readOriginal}<Icon name="down" />
        </button>
      </Show>
      <Show when={open()} fallback={<small>{t.item.excerpt} · {compactBytes(props.item.source_bytes!)}</small>}>
        <Show when={data.data()?.pages}>{(count) =>
          <PageControls page={page()!} count={count()} step={setPage} />
        }</Show>
        <Show keyed when={current()} fallback={
          <Show when={data.problem()} fallback={<span role="status" aria-label={t.chat.loading}><BusyDots /></span>}>
            <IconButton icon="refresh" label={t.attach.retry} onClick={data.reload} />
          </Show>
        }>{(loaded) =>
          <CopyMessage compact label={t.item.copyPage} text={() => loaded.text} />
        }</Show>
      </Show>
    </div>
    <pre ref={area} id={region} role="region" tabindex="0" aria-label={label()} hidden={failed()}
      aria-busy={data.busy() ? "true" : "false"}
      onKeyDown={(event) => {
        if (!open() || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        const index = page()!;
        if (event.key === "ArrowLeft" && index > 0) setPage(index - 1);
        else if (event.key === "ArrowRight" && index + 1 < (data.data()?.pages ?? 0)) setPage(index + 1);
        else if (event.key === "Escape") {
          setPage(undefined);
          toggle.focus({ preventScroll: true });
        } else return;
        event.preventDefault();
      }}>{open() ? current()?.text ?? "" : excerpt()}</pre>
    <Show when={failed()}>
      <p class="hint problem" role="status">{t.item.sourceProblem}</p>
    </Show>
  </section>;
}
