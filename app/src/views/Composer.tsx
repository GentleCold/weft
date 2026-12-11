// The message box. Enter sends where there is a keyboard; on a touch screen
// Enter is a new line and the button sends.

import { createSignal, onSettled, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { interrupt, prompt } from "../state/sessions";
import { t } from "../strings";
import { Icon } from "./ui";

const touch = window.matchMedia("(pointer: coarse)").matches;
/** What was typed but not sent, per session, so switching away loses nothing. */
const drafts = new Map<string, string>();

export function Composer(props: { sessionId: string; busy: boolean; disabled: boolean }): JSX.Element {
  // A composer serves one session for its whole life.
  const sessionId = untrack(() => props.sessionId);
  const [text, setText] = createSignal(drafts.get(sessionId) ?? "");
  const [unsent, setUnsent] = createSignal(false);
  let box!: HTMLTextAreaElement;

  const fit = () => {
    box.style.height = "auto";
    box.style.height = `${box.scrollHeight}px`;
  };
  const edit = (value: string) => {
    setText(value);
    drafts.set(sessionId, value);
    setUnsent(false);
    fit();
  };
  const send = () => {
    const message = box.value.trim();
    if (!message || props.busy || props.disabled) return;
    if (!prompt(sessionId, message)) return setUnsent(true);
    box.value = "";
    edit("");
  };
  const onKeyDown = (event: KeyboardEvent) => {
    // Enter also confirms an input-method candidate; that is not a send.
    if (event.key !== "Enter" || event.shiftKey || event.isComposing || touch) return;
    event.preventDefault();
    send();
  };
  onSettled(() => {
    fit();
    if (!touch) box.focus();
  });

  return (
    <div class="composer">
      <Show when={unsent()}>
        <p class="notice-line problem">{t.chat.notSent}</p>
      </Show>
      <div class="composer-box">
        <textarea
          ref={box}
          rows="1"
          value={text()}
          placeholder={touch ? t.chat.placeholderTouch : t.chat.placeholder}
          onInput={(event) => edit(event.currentTarget.value)}
          onKeyDown={onKeyDown}
        />
        <Show
          when={props.busy}
          fallback={
            <button
              type="button"
              class="send"
              title={t.chat.send}
              aria-label={t.chat.send}
              disabled={props.disabled || !text().trim()}
              onClick={send}
            >
              <Icon name="send" />
            </button>
          }
        >
          <button
            type="button"
            class="send stop"
            title={t.chat.stop}
            aria-label={t.chat.stop}
            onClick={() => interrupt(sessionId)}
          >
            <Icon name="stop" />
          </button>
        </Show>
      </div>
    </div>
  );
}
