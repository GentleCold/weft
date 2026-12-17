// The selected words remain selectable and copyable. Offer the actions
// beside the range, never over it, and never read hidden item details.
import { createSignal, onSettled, Show } from "solid-js";
import { codeQuote } from "../lib/source";
import { t } from "../strings";
import { CopyMessage, Icon } from "./ui";

interface Excerpt { raw: string; text: string; source?: string; left: number; top: number }

export function excerptBlock(range: Range) {
  const node = range.commonAncestorContainer;
  const element = node instanceof Element ? node : node.parentElement;
  return element?.closest<HTMLElement>(".chat-list .item[data-kind=agent] .md, .chat-list .user, .note-preview");
}

function excerpt(root: HTMLElement): Excerpt | undefined {
  const selection = window.getSelection();
  if (!selection?.rangeCount || selection.isCollapsed || !root.contains(selection.anchorNode)) return;
  const range = selection.getRangeAt(0);
  const node = range.commonAncestorContainer;
  const element = node instanceof Element ? node : node.parentElement;
  const block = excerptBlock(range);
  if (!block || !root.contains(block)) return;
  const raw = selection.toString().trim();
  if (!raw || raw.length > 262144) return;
  const rect = range.getBoundingClientRect();
  const box = root.getBoundingClientRect();
  if (!rect.height || rect.bottom < box.top || rect.top > box.bottom) return;
  const source = block.closest<HTMLElement>(".item")?.dataset.id;
  const top = rect.top - box.top;
  const below = Math.min(box.height - 48, rect.bottom - box.top + 9);
  const edge = Math.min(box.width / 2, 92);
  const left = Math.min(Math.max(edge, (rect.left + rect.right) / 2 - box.left), box.width - edge);
  return { raw, text: element?.closest("pre") ? codeQuote(raw) : raw, source,
    left, top: top >= 54 ? top - 50 : Math.max(2, below) };
}

export function ExcerptTools(props: { root: () => HTMLElement; ask: (text: string, source?: string) => boolean }) {
  const [clip, setClip] = createSignal<Excerpt>();
  const [blocked, warn] = createSignal(false);
  onSettled(() => {
    const root = props.root();
    let frame = 0;
    const changed = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => { frame = 0; setClip(excerpt(root)); });
    };
    const select = () => { warn(false); changed(); };
    document.addEventListener("selectionchange", select);
    root.addEventListener("scroll", changed, true);
    return () => {
      cancelAnimationFrame(frame);
      root.removeEventListener("scroll", changed, true);
      document.removeEventListener("selectionchange", select);
    };
  });
  const ask = () => {
    const part = clip();
    if (!part) return;
    if (!props.ask(part.text.trim().replace(/^/gm, "> ") + "\n\n", part.source)) return warn(true);
    window.getSelection()?.removeAllRanges();
  };
  return <Show when={clip()}>{(part) =>
    <div class="excerpt-tools" onPointerDown={(event) => event.preventDefault()}
      style={{ left: part().left + "px", top: part().top + "px" }}>
      <Show when={!blocked()} fallback={<span class="problem" role="alert">{t.thread.noInput}</span>}>
        <button onClick={ask}><Icon name="fork" />{t.thread.askSelection}</button>
        <CopyMessage compact text={() => part().raw} />
      </Show>
    </div>}
  </Show>;
}
