// The message box. Enter sends where there is a keyboard; on a touch screen
// Enter is a new line and the button sends. What is typed is Markdown and
// shows as it will read. A message sent while the agent works waits in the
// queue shown above the box. A message that starts with `/btw` is a side
// question: it goes to a copy of the conversation and its answer shows above
// the box, outside the session. A lone `/` and what follows it lists the
// commands and skills the CLI takes. The side question and what is typed
// and not sent belong to the session: every device shows them.

import { createEffect, createMemo, createSignal, For, onSettled, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { touch } from "../lib/device";
import { createEditor, type Editor } from "../lib/editor";
import { allowed } from "../lib/notify";
import type { Cli, Queued } from "../proto";
import {
  askSide,
  content,
  dismissSide,
  interrupt,
  prompt,
  query,
  sendNow,
  setDraft,
  unqueue,
} from "../state/sessions";
import { t } from "../strings";
import { Markdown } from "./Markdown";
import { Choices, type Choice } from "./pick";
import { Icon, IconButton } from "./ui";

const SIDE = /^\/btw\s+(\S[\s\S]*)$/;
/** A message that is so far one word after a slash: a command being typed. */
const COMMAND = /^\/(\S*)$/;

/** What each CLI takes besides its skills. */
const COMMANDS: Record<Cli, Choice[]> = {
  claude: [
    { value: "/btw", label: "/btw", note: t.command.btw },
    { value: "/compact", label: "/compact", note: t.command.compact },
    { value: "/context", label: "/context", note: t.command.context },
  ],
  codex: [
    { value: "/btw", label: "/btw", note: t.command.btw },
    { value: "/compact", label: "/compact", note: t.command.compact },
  ],
  agy: [],
};
/** How a skill is called for by name. */
const SKILL_SIGN: Record<Cli, string> = { claude: "/", codex: "$", agy: "" };

/** True once the system was asked whether this device may show notifications. */
let asked = false;

export function Composer(props: {
  sessionId: string;
  cli: Cli;
  busy: boolean;
  disabled: boolean;
  queue: Queued[];
  /** Whether the box takes the keyboard when it appears. */
  focus: boolean;
}): JSX.Element {
  // A composer serves one session for its whole life.
  const sessionId = untrack(() => props.sessionId);
  const cli = untrack(() => props.cli);
  const text = () => content.views[sessionId]?.draft ?? "";
  const [unsent, setUnsent] = createSignal(false);
  let box!: HTMLDivElement;
  let holder!: HTMLDivElement;
  let editor: Editor | undefined;

  // The commands on offer while the message is a slash and a word.
  const [skills, setSkills] = createSignal<Choice[]>();
  const [shut, setShut] = createSignal(false);
  const [active, setActive] = createSignal(0);
  const typed = createMemo(() => COMMAND.exec(text())?.[1].toLowerCase() ?? null);
  const matches = createMemo(() => {
    const word = typed();
    if (word === null) return [];
    const all = [...COMMANDS[cli], ...(skills() ?? [])];
    const starts = all.filter((choice) => choice.value.slice(1).toLowerCase().startsWith(word));
    const holds = all.filter((choice) => !starts.includes(choice) && choice.value.toLowerCase().includes(word));
    return [...starts, ...holds];
  });
  const offering = () => !shut() && matches().length > 0;
  // The skills are asked for once, the first time a slash is typed.
  let wanted = false;
  createEffect(typed, (word) => {
    if (word === null || wanted || !SKILL_SIGN[cli]) return;
    wanted = true;
    query(sessionId, { kind: "extensions" }, "extensions")
      .then(({ extensions }) =>
        setSkills(
          extensions
            .filter((extension) => extension.kind === "skill" && extension.enabled)
            .map((skill) => {
              const call = `${SKILL_SIGN[cli]}${skill.name}`;
              return { value: call, label: call, note: skill.description };
            }),
        ),
      )
      .catch(() => (wanted = false));
  });

  const edit = (value: string) => {
    setDraft(sessionId, value);
    setUnsent(false);
    setShut(false);
    setActive(0);
  };
  const take = (choice: Choice) => {
    const value = `${choice.value} `;
    editor?.setText(value);
    edit(value);
    editor?.focus();
  };
  const send = () => {
    const message = (editor?.text() ?? "").trim();
    if (!message || props.disabled) return;
    const side = SIDE.exec(message);
    const sent = side ? askSide(sessionId, side[1]) : prompt(sessionId, message);
    if (!sent) return setUnsent(true);
    editor?.setText("");
    edit("");
    // A turn is under way: the moment to ask for leave to say when it ends.
    if (!asked) void allowed(true);
    asked = true;
  };
  // While commands are on offer the keys that move in a list go to it.
  const onKey = (event: KeyboardEvent): boolean => {
    if (!offering()) return false;
    const { key } = event;
    const count = matches().length;
    if (key === "ArrowDown") setActive((at) => (at + 1) % count);
    else if (key === "ArrowUp") setActive((at) => (at + count - 1) % count);
    else if (key === "Enter" || key === "Tab") take(matches()[Math.min(active(), count - 1)]);
    else if (key === "Escape") setShut(true);
    else return false;
    return true;
  };
  const hint = () => (props.busy ? t.chat.placeholderBusy : t.chat.placeholder);
  // A press on the bar's bare part is a press into the text.
  const onBar = (event: PointerEvent) => {
    if ((event.target as Element).closest("button")) return;
    event.preventDefault();
    editor?.focus();
  };
  onSettled(() => {
    const made = createEditor(holder, {
      text: untrack(text),
      placeholder: untrack(hint),
      enterSends: !touch,
      onChange: edit,
      onSubmit: send,
      onKey,
    });
    editor = made;
    if (!touch && props.focus) made.focus();
    return () => made.destroy();
  });
  // The draft also changes when another device types.
  createEffect(text, (value) => editor?.setText(value));
  createEffect(hint, (value) => editor?.setPlaceholder(value));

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
      <Show when={offering()}>
        <Choices anchor={box} choices={matches()} active={active()} onPick={take} />
      </Show>
      <div class="composer-box" ref={box}>
        <div class="composer-text" ref={holder} />
        <div class="composer-bar" onPointerDown={onBar}>
          <span class="grow" />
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
    </div>
  );
}
