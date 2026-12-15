import { createEffect, createSignal, onCleanup, Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import { byId } from "../lib/list";
import { hub } from "../state/hub";
import { content, prompt } from "../state/sessions";
import { selected, type Viewing } from "../state/ui";
import { t } from "../strings";
import { Button, Icon, IconButton } from "./ui";

type Source = Exclude<Viewing, { kind: "terminal" }>;
interface Quotation { location: string; text: string }

const MAX = 32_768;
const elementOf = (node: Node) => node instanceof Element ? node : node.parentElement;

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
    const start = (before.toString().match(/\n/g)?.length ?? 0) + 1;
    const end = start + text.replace(/\n$/, "").split("\n").length - 1;
    const revision = source.commit ? " @ " + source.commit.slice(0, 12) : "";
    return { location: source.path + ":" + start + (start === end ? "" : "-" + end) + revision, text };
  }
  const file = first?.closest<HTMLElement>(".diff");
  const start = first?.closest<HTMLElement>(".diff-line");
  const end = last?.closest<HTMLElement>(".diff-line");
  if (!start || !end || !file?.contains(end) || !file.dataset.path) return;
  const split = !!start.closest(".diff-pair");
  const side = split ? start.matches(":first-child") ? "before" : "after" : undefined;
  const lines: string[] = [];
  let size = 0;
  let line = "";
  for (const row of file.querySelectorAll<HTMLElement>(".diff-line")) {
    if (!range.intersectsNode(row)) continue;
    if (side && !row.dataset[side]) continue;
    const cell = row.querySelector(".diff-text");
    if (!cell || !range.intersectsNode(cell) || row.dataset.line === "blank") continue;
    const part = range.cloneRange();
    if (!cell.contains(range.startContainer)) part.setStart(cell, 0);
    if (!cell.contains(range.endContainer)) part.setEnd(cell, cell.childNodes.length);
    const prefix = side ? "" : row.dataset.line === "del" ? "-" : row.dataset.line === "add" ? "+" : " ";
    const text = prefix + part.toString();
    line ||= row.dataset.after ?? row.dataset.before ?? "";
    lines.push(text);
    size += text.length;
    if (size > MAX) break;
  }
  if (!lines.length) return;
  const label = side ? t.review[side] : t.review.diff;
  const commit = source.kind === "git" && source.query.kind === "git_show" ? " @ " + source.query.commit.slice(0, 12) : "";
  return { location: file.dataset.path + (line && ":" + line) + commit + " · " + label, text: lines.join("\n") };
}

export function Review(props: { source: Source; active: boolean }): JSX.Element {
  const [quote, setQuote] = createSignal<Quotation>();
  const [comment, setComment] = createSignal("");
  const [status, setStatus] = createSignal("");
  let root!: HTMLElement;
  let locked = false;
  let timer = 0;
  const session = () => props.source.sessionId;
  const allowed = () => session() === selected() && content.views[session()]?.loaded &&
    byId(hub.sessions, session())?.needs_access === false;
  const close = () => {
    locked = false;
    window.clearTimeout(timer);
    setComment("");
    setQuote(undefined);
    setStatus("");
    window.getSelection()?.removeAllRanges();
  };
  onCleanup(() => window.clearTimeout(timer));
  createEffect(() => props.active, (active) => {
    if (!active) return;
    let frame = 0;
    const changed = () => {
      if (locked || frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (locked || !root.parentElement) return;
        const chosen = quotation(root.parentElement, props.source);
        setQuote(chosen);
        if (chosen) setStatus("");
      });
    };
    document.addEventListener("selectionchange", changed);
    return () => {
      document.removeEventListener("selectionchange", changed);
      cancelAnimationFrame(frame);
    };
  });
  const submit = () => {
    const part = quote();
    if (!part || !comment().trim() || !allowed() || part.text.length > MAX) return;
    const longest = Math.max(2, ...Array.from(part.text.matchAll(/`+/g), (match) => match[0].length));
    const fence = "`".repeat(longest + 1);
    const message = [comment().trim(), "", part.location, fence, part.text, fence].join("\n");
    if (!prompt(session(), message)) return setStatus(t.review.failed);
    close();
    setStatus(t.review.queued);
    timer = window.setTimeout(() => setStatus(""), 2600);
  };
  return (
    <footer class="code-review" ref={root} hidden={!quote() && !status()}>
      <Show when={quote()}>{(part) => (
        <>
          <div class="review-location">
            <Icon name="edit" /><code title={part().location}>{part().location}</code>
            <IconButton icon="close" label={t.common.cancel} onClick={close} />
          </div>
          <Show when={part().text.length <= MAX} fallback={<p class="problem">{t.review.limit}</p>}>
            <div class="review-entry">
              <textarea rows={2} aria-label={t.review.title} placeholder={t.review.comment} value={comment()}
                onPointerDown={() => { locked = true; }} onFocus={() => { locked = true; }}
                onInput={(event) => setComment(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.isComposing || event.keyCode === 229) return;
                  if (event.key === "Escape") { event.stopPropagation(); close(); }
                  if (event.key === "Enter" && event.shiftKey) { event.preventDefault(); submit(); }
                }} />
              <Button kind="primary" onClick={submit} disabled={!allowed() || !comment().trim()}>{t.review.send}</Button>
            </div>
            <Show when={!allowed()}><p class="problem">{t.review.unavailable}</p></Show>
          </Show>
        </>
      )}</Show>
      <Show when={status()}><p role="status">{status()}</p></Show>
    </footer>
  );
}
