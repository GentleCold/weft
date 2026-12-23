import { createSignal, flush, onSettled, Show } from "solid-js";

import { HIT_LIMIT } from "../lib/find";
import { t } from "../strings";
import { Icon, IconButton } from "./ui";

// A refreshed Git revision replaces its rows and navigation requests,
// but the find query and caret belong to the file.
export function findState() {
  const [opened, show] = createSignal(false);
  const [text, setText] = createSignal("");
  // A layout change can renumber a match without requesting a jump.
  // Enter can request a jump without changing the match.
  const [index, remember] = createSignal(0);
  const [request, advance] = createSignal(0);
  const reveal = (next: number) => {
    remember(next);
    advance(n => n + 1);
  };
  let shown = 0;
  // A new revision refreshes highlights. Only a new command moves the viewport.
  const pending = () => shown !== request();
  const consume = () => { shown = request(); };
  return {
    opened, show, text, setText, index, remember, request, reveal, pending, consume,
    editing: undefined as HTMLInputElement | undefined,
  };
}

/** One find bar per reader. The reader owns matching and scrolling. */
export function findBar(
  count: () => number, prepare: () => void, restore: () => void, anchored?: () => number,
  state = findState(),
) {
  const { opened, show, text, setText, index, remember, request, reveal, pending, consume } = state;
  const position = () => Math.min(anchored?.() ?? index(), Math.max(0, count() - 1));
  let field!: HTMLInputElement;
  const change = (value: string) => {
    setText(value);
    reveal(0);
  };
  const open = (initial?: string, waiting?: HTMLInputElement | null) => {
    prepare();
    if (initial !== undefined) change(initial);
    else if (!opened()) reveal(index());
    show(true);
    // Commit before returning to the keyboard. This also lets a slow reader
    // hand off the latest selection without an unfocused animation frame.
    flush();
    if (!field?.isConnected || !field.getClientRects().length) return;
    const caret = waiting?.value ? [waiting.selectionStart, waiting.selectionEnd] as const : undefined;
    field.focus({ preventScroll: true });
    if (caret) field.setSelectionRange(...caret);
    else field.select();
  };
  const close = () => { state.editing = undefined; show(false); };
  const dismiss = () => { close(); restore(); };
  const step = (delta: number) => {
    const length = count();
    if (length) reveal((position() + delta + length) % length);
  };
  function Controls() {
    onSettled(() => {
      const old = state.editing;
      if (!old || old === field || !field || !field.getClientRects().length) return;
      state.editing = undefined;
      if (document.activeElement !== document.body && document.activeElement !== old) return;
      field.focus({ preventScroll: true });
      field.setSelectionRange(old.selectionStart, old.selectionEnd);
    });
    return <>
      <button class="code-find" type="button" title={t.git.find} aria-label={t.git.find} onClick={(e) => {
        const waiting = e.currentTarget.closest(".dock-view")?.querySelector<HTMLInputElement>(".pending-find:focus");
        open(waiting?.value || undefined, waiting);
      }}>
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
          <input ref={field} type="text" aria-label={t.git.find} placeholder={t.git.find}
            maxlength={256}
            onFocus={() => { state.editing = field; }}
            onBlur={() => {
              // Removing a focused input can fire blur before it is detached.
              queueMicrotask(() => { if (state.editing === field && field.isConnected) state.editing = undefined; });
            }}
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
  const needle = () => opened() ? text() : "";
  return { opened, request, pending, consume, needle, index, remember, position, open, close, step, Controls };
}
