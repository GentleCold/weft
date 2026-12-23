import { createSignal, Show } from "solid-js";

import { HIT_LIMIT } from "../lib/find";
import { currentVisit } from "../state/ui";
import { t } from "../strings";
import { Icon, IconButton } from "./ui";

/** One find bar per reader. The reader owns matching and scrolling. */
export function findBar(
  count: () => number, prepare: () => void, restore: () => void, anchored?: () => number,
) {
  const [opened, show] = createSignal(false);
  const [text, setText] = createSignal("");
  // Even the sole match can be off-screen when the reader presses Enter.
  const [request, reveal] = createSignal({ index: 0 });
  const position = () => Math.min(anchored?.() ?? request().index, Math.max(0, count() - 1));
  let field!: HTMLInputElement;
  const change = (value: string) => {
    setText(value);
    reveal({ index: 0 });
  };
  const open = (initial?: string) => {
    prepare();
    if (initial !== undefined) change(initial);
    show(true);
    const current = currentVisit();
    requestAnimationFrame(() => {
      if (current() && field?.isConnected && field.getClientRects().length) {
        field.focus();
        field.select();
      }
    });
  };
  const close = () => show(false);
  const dismiss = () => { close(); restore(); };
  const step = (delta: number) => {
    const length = count();
    if (length) reveal({ index: (position() + delta + length) % length });
  };
  function Controls() {
    return <>
      <button class="code-find" type="button" title={t.git.find} aria-label={t.git.find} onClick={() => open()}>
        <Icon name="search" />
      </button>
      <Show when={opened()}>
        <form onSubmit={(event) => { event.preventDefault(); step(1); }}
          onKeyDown={(event) => {
            if (event.isComposing || event.keyCode === 229) return;
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              dismiss();
            } else if (event.key === "Enter" && event.target === field) {
              event.preventDefault();
              step(event.shiftKey ? -1 : 1);
            }
          }}>
          <input ref={field} type="text" aria-label={t.git.find} placeholder={t.git.find} maxlength={256}
            value={text()} onInput={(event) => change(event.currentTarget.value)} />
          <Show when={text()}>
            <small role="status">
              {count() ? `${position() + 1}/${count()}${count() >= HIT_LIMIT ? "+" : ""}` : t.git.noMatches}
            </small>
          </Show>
          <IconButton icon="back" label={t.git.previous} onClick={() => step(-1)} />
          <IconButton icon="chevron" label={t.git.next} onClick={() => step(1)} />
          <IconButton icon="close" label={t.git.closeFind} onClick={dismiss} />
        </form>
      </Show>
    </>;
  }
  return { opened, request, needle: () => opened() ? text() : "", position, open, close, step, Controls };
}
