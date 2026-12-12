// The message box. Enter sends where there is a keyboard; on a touch screen
// Enter is a new line and the button sends. A message sent while the agent
// works waits in the queue shown above the box. A message that starts with
// `/btw` is a side question: it goes to a copy of the conversation and its
// answer shows above the box, outside the session. The side question and
// what is typed and not sent belong to the session: every device shows them.

import { createEffect, createSignal, For, onSettled, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { allowed } from "../lib/notify";
import type { Queued } from "../proto";
import { askSide, content, dismissSide, interrupt, prompt, sendNow, setDraft, unqueue } from "../state/sessions";
import { t } from "../strings";
import { Markdown } from "./Markdown";
import { Icon, IconButton } from "./ui";

const SIDE = /^\/btw\s+(\S[\s\S]*)$/;

const touch = window.matchMedia("(pointer: coarse)").matches;
/** True once the system was asked whether this device may show notifications. */
let asked = false;

export function Composer(props: {
  sessionId: string;
  busy: boolean;
  disabled: boolean;
  queue: Queued[];
  /** Whether the box takes the keyboard when it appears. */
  focus: boolean;
}): JSX.Element {
  // A composer serves one session for its whole life.
  const sessionId = untrack(() => props.sessionId);
  const text = () => content.views[sessionId]?.draft ?? "";
  const [unsent, setUnsent] = createSignal(false);
  let box!: HTMLTextAreaElement;

  const fit = () => {
    box.style.height = "auto";
    box.style.height = `${box.scrollHeight}px`;
  };
  const edit = (value: string) => {
    setDraft(sessionId, value);
    setUnsent(false);
  };
  // The draft also changes when another device types.
  createEffect(text, fit);
  const send = () => {
    const message = box.value.trim();
    if (!message || props.disabled) return;
    const side = SIDE.exec(message);
    const sent = side ? askSide(sessionId, side[1]) : prompt(sessionId, message);
    if (!sent) return setUnsent(true);
    box.value = "";
    edit("");
    // A turn is under way: the moment to ask for leave to say when it ends.
    if (!asked) void allowed(true);
    asked = true;
  };
  const onKeyDown = (event: KeyboardEvent) => {
    // Enter also confirms an input-method candidate; that is not a send.
    if (event.key !== "Enter" || event.shiftKey || event.isComposing || touch) return;
    event.preventDefault();
    send();
  };
  onSettled(() => {
    fit();
    if (!touch && props.focus) box.focus();
  });

  return (
    <div class="composer">
      <Show when={unsent()}>
        <p class="notice-line problem">{t.chat.notSent}</p>
      </Show>
      <Show when={content.views[sessionId]?.side}>
        {(side) => (
          <section class="side-note">
            <header>
              <span class="chip">{t.chat.side}</span>
              <span class="queue-text">{side().question}</span>
              <IconButton icon="close" label={t.common.close} onClick={() => dismissSide(sessionId)} />
            </header>
            <Show
              when={side().answer !== null}
              fallback={<p class={{ hint: true, problem: !!side().problem }}>{side().problem || t.chat.sideAsking}</p>}
            >
              <Markdown text={side().answer ?? ""} final sessionId={sessionId} />
            </Show>
          </section>
        )}
      </Show>
      <Show when={props.queue.length > 0}>
        <ul class="queue">
          <For each={props.queue}>
            {(queued) => (
              <li>
                <span class="muted">{t.chat.queued}</span>
                <span class="queue-text">{queued.text}</span>
                <IconButton
                  icon="bolt"
                  label={props.busy ? t.chat.sendNowBusy : t.chat.sendNow}
                  onClick={() => sendNow(sessionId, queued.id)}
                />
                <IconButton icon="close" label={t.chat.unqueue} onClick={() => unqueue(sessionId, queued.id)} />
              </li>
            )}
          </For>
        </ul>
      </Show>
      <div class="composer-box">
        <textarea
          ref={box}
          rows="1"
          value={text()}
          placeholder={props.busy ? t.chat.placeholderBusy : t.chat.placeholder}
          onInput={(event) => edit(event.currentTarget.value)}
          onKeyDown={onKeyDown}
        />
        <Show when={props.busy}>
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
        <button
          type="button"
          class="send"
          title={props.busy ? t.chat.queue : t.chat.send}
          aria-label={props.busy ? t.chat.queue : t.chat.send}
          disabled={props.disabled || !text().trim()}
          onClick={send}
        >
          <Icon name="send" />
        </button>
      </div>
    </div>
  );
}
