import { createEffect, createSignal, onCleanup, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { byId } from "../lib/list";
import { codeQuote, revisionLabel } from "../lib/source";
import { openNote, openSide } from "../state/thread";
import { lineNumber } from "../lib/symbols";
import { hub, machineOf, sessionOf } from "../state/hub";
import { content, prompt } from "../state/sessions";
import { dismissReview, hideViewer, protectReview, select, selected, type Viewing } from "../state/ui";
import { t } from "../strings";
import { Button, Icon, IconButton } from "./ui";

type Source = Exclude<Viewing, { kind: "terminal" }>;
type Side = "before" | "after";
type Fragments = Map<string, { source: string; from: number; to: number }>;
interface Quotation { location: string; text: string; path?: string; ranges: Range[] | Fragments }

const MAX = 32_768;
const elementOf = (node: Node) => node instanceof Element ? node : node.parentElement;

function splitSide(row: HTMLElement): Side | undefined {
  if (row.parentElement?.classList.contains("diff-pair")) return row.matches(":first-child") ? "before" : "after";
}

// Context and hunk headers occur twice in split view. In unified view
// either side can resolve to the same cell.
function lineKey(row: HTMLElement, side: Side) {
  const { line } = row.dataset;
  const at = line === "hunk" ? row.querySelector(".diff-text")?.textContent : row.dataset[side];
  return side + ":" + line + ":" + at;
}

function patchRanges(page: Element, path: string, fragments: Fragments) {
  const file = page.querySelector<HTMLElement>(".diff");
  const ranges: Range[] = [];
  if (file?.dataset.path !== path) return ranges;
  for (const row of file.querySelectorAll<HTMLElement>(".diff-line")) {
    const side = splitSide(row);
    const part = side ? fragments.get(lineKey(row, side))
      : fragments.get(lineKey(row, "after")) ?? fragments.get(lineKey(row, "before"));
    if (!part) continue;
    const node = row.querySelector(".diff-text")?.firstChild;
    if (!(node instanceof Text) || node.data !== part.source) continue;
    const range = document.createRange();
    range.setStart(node, part.from);
    range.setEnd(node, part.to);
    ranges.push(range);
    if (ranges.length === fragments.size) break;
  }
  return ranges;
}

// Visible readers share one CSS highlight. Remove only this reader's ranges.
function highlight(ranges: Range[]) {
  if (!ranges.length) return;
  const name = "weft-review";
  const mark = CSS.highlights.get(name) ?? new Highlight();
  for (const range of ranges) mark.add(range);
  CSS.highlights.set(name, mark);
  return () => {
    for (const range of ranges) mark.delete(range);
    if (!mark.size) CSS.highlights.delete(name);
  };
}

/** Preserve the selected source, omitting gutters and the other side of a split diff. */
function quotation(view: Element, source: Source): Quotation | undefined {
  const selection = window.getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return;
  const range = selection.getRangeAt(0);
  if (!view.contains(range.commonAncestorContainer)) return;
  const first = elementOf(range.startContainer);
  const last = elementOf(range.endContainer);
  const code = first?.closest(".viewer-code code");
  if (source.kind === "file" && code && code.contains(last ?? null)) {
    const text = range.toString().slice(0, MAX + 1);
    if (!text.trim()) return;
    const before = document.createRange();
    before.selectNodeContents(code);
    before.setEnd(range.startContainer, range.startOffset);
    const start = lineNumber(before.toString());
    const end = start + lineNumber(text.replace(/\n$/, "")) - 1;
    const revision = revisionLabel(source.commit);
    return { location: source.path + ":" + start + (start === end ? "" : "-" + end) + revision, text,
      ranges: [range.cloneRange()] };
  }
  const file = first?.closest<HTMLElement>(".diff");
  const start = first?.closest<HTMLElement>(".diff-line");
  const end = last?.closest<HTMLElement>(".diff-line");
  if (!start || !end || !file?.contains(end) || !file.dataset.path) return;
  const side = splitSide(start);
  const lines: string[] = [];
  // A Git draft outlives the rows. Keep UTF-16 offsets and the entire
  // source line so a changed line cannot match on the selected text alone.
  const ranges: Range[] | Fragments = source.kind === "git" ? new Map() : [];
  let size = 0;
  let line = "";
  let lastLine = "";
  let old = false;
  // Walk only selected rows on the chosen side, even in a long patch.
  const next = (row: HTMLElement) => {
    let sibling = (side ? row.parentElement : row)?.nextElementSibling;
    while (sibling?.classList.contains("diff-gap")) sibling = sibling.nextElementSibling;
    return side ? sibling?.children[side === "before" ? 0 : 1] : sibling;
  };
  for (let row: HTMLElement | null = start; row && range.intersectsNode(row); row = next(row) as HTMLElement | null) {
    if (side && !row.dataset[side] && row.dataset.line !== "hunk") continue;
    const cell = row.querySelector(".diff-text");
    if (!cell || !range.intersectsNode(cell) || row.dataset.line === "blank") continue;
    const part = range.cloneRange();
    if (!cell.contains(range.startContainer)) part.setStart(cell, 0);
    if (!cell.contains(range.endContainer)) part.setEnd(cell, cell.childNodes.length);
    const prefix = side ? "" : row.dataset.line === "del" ? "-" : row.dataset.line === "add" ? "+" : " ";
    const selected = part.toString();
    const text = prefix + selected;
    if (!line && (row.dataset.after || row.dataset.before)) {
      old = side === "before" || !row.dataset.after;
      line = (old ? row.dataset.before : row.dataset.after)!;
    }
    lastLine = (old ? row.dataset.before : row.dataset.after) ?? lastLine;
    lines.push(text);
    if (Array.isArray(ranges)) ranges.push(part);
    else if (selected) {
      const from = part.startContainer === cell.firstChild ? part.startOffset : 0;
      const key = lineKey(row, side ?? (row.dataset.line === "del" ? "before" : "after"));
      ranges.set(key, { source: cell.textContent, from, to: from + selected.length });
    }
    size += text.length;
    if (size > MAX) break;
  }
  if (!lines.length) return;
  const label = side ? t.review[side] : old ? t.review.before : t.review.diff;
  const commit = source.kind === "git" ? revisionLabel(source.commit, source.range) : "";
  const position = line && ":" + line + (lastLine && lastLine !== line ? "-" + lastLine : "");
  const path = file.dataset.path;
  const display = /[\r\n]/.test(path) ? JSON.stringify(path) : path;
  return { path, location: display + position + commit + " · " + label, text: lines.join("\n"), ranges };
}

export function Review(props: { source: Source; active: boolean; path?: string; returnTo?: (path: string) => void }): JSX.Element {
  const [quote, setQuote] = createSignal<Quotation>();
  const [comment, setComment] = createSignal("");
  const [status, setStatus] = createSignal("");
  let root!: HTMLElement;
  let locked = false;
  let timer = 0;
  const session = () => props.source.sessionId;
  const away = () => props.returnTo && quote()?.path !== props.path;
  const allowed = () => {
    const target = sessionOf(session());
    return props.active && !away() && session() === selected() && content.views[session()]?.loaded &&
      target?.needs_access === false && !target.archived && !!machineOf(byId(hub.presets, target.preset_id))?.endpoint;
  };
  const close = () => {
    locked = false;
    window.clearTimeout(timer);
    edit("");
    setQuote(undefined);
    setStatus("");
    const selection = window.getSelection();
    if (selection?.anchorNode && root.parentElement?.contains(selection.anchorNode)) selection.removeAllRanges();
  };
  const tab = untrack(() => props.source);
  const edit = (text: string) => {
    setComment(text);
    protectReview(tab, !!text);
  };
  const dismiss = () => dismissReview(tab, close);
  const collect = (note: boolean) => {
    const selected = quote();
    if (!selected || !allowed()) return;
    const text = [selected.location, codeQuote(selected.text)].join("\n");
    if (note) openNote(session(), undefined, { text });
    else openSide(session(), text);
    if (!comment()) close();
    hideViewer();
    select(session());
  };
  onCleanup(() => {
    protectReview(tab, false);
    window.clearTimeout(timer);
  });
  // Keep the exact quoted text visible when focus moves to the comment.
  // Highlight ranges never change the code DOM or the copied source.
  createEffect(() => props.active && !away() && quote(), (part) => {
    if (!part || !CSS.highlights || typeof Highlight === "undefined") return;
    const { ranges, path } = part;
    if (Array.isArray(ranges)) return highlight(ranges);
    // The page survives file loads, layout switches and paging. Its rows
    // do not, so keep live ranges only while their cells are mounted.
    const page = root.parentElement?.querySelector(".patch-page");
    if (!page || !path || !ranges.size) return;
    const restore = () => highlight(patchRanges(page, path, ranges));
    let clear = restore();
    const observer = new MutationObserver(() => { clear?.(); clear = restore(); });
    observer.observe(page, { childList: true, subtree: true, characterData: true });
    return () => { observer.disconnect(); clear?.(); };
  });
  createEffect(() => props.active && [props.path], (active) => {
    if (!active) return;
    if (!untrack(comment)) {
      locked = false;
      if (tab.kind !== "git" || untrack(quote)?.path !== active[0]) setQuote(undefined);
    }
    // Switching sides or pages can remove the browser's selection. Keep
    // the original quotation until the reader picks code again or cancels.
    let choosing = false;
    const begin = (event: PointerEvent) => {
      choosing = !event.ctrlKey && !event.metaKey && !document.documentElement.hasAttribute("data-space") &&
        event.target instanceof Element && !!event.target.closest(".diff-text");
    };
    const area = root.parentElement;
    if (tab.kind === "git") area?.addEventListener("pointerdown", begin);
    let frame = 0;
    const changed = () => {
      if (locked || frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (locked || !root.parentElement) return;
        const chosen = quotation(root.parentElement, props.source);
        if (tab.kind === "git" && !chosen && !choosing) return;
        choosing = false;
        setQuote(chosen);
        if (chosen) setStatus("");
      });
    };
    document.addEventListener("selectionchange", changed);
    return () => {
      area?.removeEventListener("pointerdown", begin);
      document.removeEventListener("selectionchange", changed);
      cancelAnimationFrame(frame);
    };
  });
  let sending = false;
  const submit = async () => {
    if (sending) return;
    const part = quote();
    const original = comment();
    const target = session();
    if (!part || !comment().trim() || !allowed() || part.text.length > MAX) return;
    const message = [comment().trim(), "", part.location, codeQuote(part.text)].join("\n");
    sending = true;
    try {
      const ok = await prompt(target, message);
      if (part !== quote() || original !== comment() || target !== session() || !root.isConnected) return;
      if (!ok) return setStatus(t.review.failed);
    } finally {
      sending = false;
    }
    close();
    setStatus(t.review.queued);
    timer = window.setTimeout(() => setStatus(""), 2600);
  };
  return (
    <footer class="code-review" ref={root} hidden={!props.active || !quote() && !status()}>
      <Show when={quote()}>{(part) => (
        <>
          <div class="review-location">
            <Icon name="edit" /><code title={part().location}><bdi>{part().location}</bdi></code>
            <Show when={part().text.length <= MAX && allowed()}>
              <IconButton icon="side" label={t.thread.askSelection} onClick={() => collect(false)} />
              <IconButton icon="note" label={t.thread.add} onClick={() => collect(true)} />
            </Show>
            <IconButton icon="close" label={t.common.cancel} onClick={dismiss} />
          </div>
          <Show when={part().text.length <= MAX} fallback={<p class="problem">{t.review.limit}</p>}>
            <div class="review-entry">
              <textarea rows={2} aria-label={t.review.title} placeholder={t.review.comment} value={comment()}
                onPointerDown={() => { locked = true; }} onFocus={() => { locked = true; }}
                onInput={(event) => edit(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.isComposing || event.keyCode === 229) return;
                  if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); void dismiss(); }
                  if (event.key === "Enter" && event.shiftKey) { event.preventDefault(); submit(); }
                }} />
              <Button kind="primary" onClick={submit} disabled={!allowed() || !comment().trim()}>{t.review.send}</Button>
            </div>
            <Show when={!allowed()}>
              <Show when={away()} fallback={<p class="problem">{t.review.unavailable}</p>}>
                <Button onClick={() => props.returnTo?.(part().path!)}>{t.review.return}</Button>
              </Show>
            </Show>
          </Show>
        </>
      )}</Show>
      <Show when={status()}><p role="status">{status()}</p></Show>
    </footer>
  );
}
