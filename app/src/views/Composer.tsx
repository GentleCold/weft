// The message box. Enter sends where there is a keyboard; on a touch screen
// Enter is a new line and the button sends. What is typed is Markdown and
// shows as it will read. A message sent while the agent works waits in the
// queue shown above the box. A message that starts with `/btw` is a side
// question: it goes to a copy of the conversation and its answer shows above
// the box, outside the session. A lone `/` and what follows it lists the
// commands and skills the CLI takes. The side question and what is typed
// and not sent belong to the session: every device shows them. The bar
// under the text holds the model and the effort of the session's next turns.
// Pictures and files go along with a message: picked with the clip, pasted,
// or dropped on the session. They wait over the text, on this device only.

import { createEffect, createMemo, createSignal, For, onSettled, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { touch } from "../lib/device";
import { createEditor, type Editor } from "../lib/editor";
import { allowed } from "../lib/notify";
import { EFFORTS, type Bot, type Cli, type Effort, type PermissionMode, type Queued, type Session } from "../proto";
import { attach, pendingOf, readyOf, sentFiles, uploading } from "../state/attachments";
import { models, PERMISSIONS, tuneSession, wantModels } from "../state/hub";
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
  withdraw,
} from "../state/sessions";
import { outbox } from "../state/outbox";
import { t } from "../strings";
import { PendingFiles } from "./attachments";
import { Markdown } from "./Markdown";
import { Choices, type Choice, Select } from "./pick";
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
    { value: "/usage", label: "/usage", note: t.command.usage },
  ],
  codex: [
    { value: "/btw", label: "/btw", note: t.command.btw },
    { value: "/compact", label: "/compact", note: t.command.compact },
  ],
  agy: [],
};
/** How a skill or a command of the CLI's is called for by name. */
const SKILL_SIGN: Record<Cli, string> = { claude: "/", codex: "$", agy: "" };

/** True once the system was asked whether this device may show notifications. */
let asked = false;

/** A box narrower than this has a short bar. */
const TIGHT = 560;

/** The model, the effort and the permission of a session's next turns: its
 *  own, or its bot's while it has none. In a `tight` bar the names give way
 *  to shorter ones. */
function Tune(props: { session: Session; bot: Bot; tight: boolean }): JSX.Element {
  onSettled(wantModels);
  const NONE = "";
  const modelChoices = createMemo((): Choice[] => {
    const own = props.session.model;
    const listed = models();
    // A short bar has room for the model's name, not for who serves it.
    const brief = (id: string) => (props.tight ? id.slice(id.lastIndexOf("/") + 1) : undefined);
    const usual = props.bot.model ?? t.chat.defaultModel;
    return [
      { value: NONE, label: usual, brief: brief(usual), note: t.chat.botDefault },
      // A model the provider no longer lists stays on offer while it is chosen.
      ...(own && !listed.includes(own) ? [own] : [])
        .concat(listed)
        .map((id) => ({ value: id, label: id, brief: brief(id) })),
    ];
  });
  const effortChoices = createMemo((): Choice[] => [
    {
      value: NONE,
      label: props.bot.effort ? t.effort[props.bot.effort] : t.effort.auto,
      // In a short bar the word before it says enough while nothing is chosen.
      brief: props.tight && !props.bot.effort ? "" : undefined,
      note: t.chat.botDefault,
    },
    ...EFFORTS[props.bot.cli].map((effort) => ({ value: effort as string, label: t.effort[effort] })),
  ]);
  const permissionChoices = createMemo((): Choice[] => {
    // A short bar has room for two characters of it.
    const choice = (value: string, mode: PermissionMode, note?: string): Choice => ({
      value,
      label: t.permission[mode].label,
      brief: props.tight ? t.permission[mode].brief : undefined,
      note,
    });
    return [choice(NONE, props.bot.permission, t.chat.botDefault), ...PERMISSIONS.map((mode) => choice(mode, mode))];
  });
  /** Changes one of the three; the others stay as they are. */
  const tune = (change: Partial<Pick<Session, "model" | "effort" | "permission">>) => {
    const { model, effort, permission } = props.session;
    tuneSession(props.session.id, { model, effort, permission, ...change });
  };
  return (
    <>
      <Select
        small
        mono
        value={props.session.model ?? NONE}
        options={modelChoices()}
        label={`${t.chat.model}：${t.chat.tuneHint}`}
        find={models().length > 8 ? t.chat.findModel : undefined}
        onChange={(model) => tune({ model: model || null })}
      />
      <Show when={EFFORTS[props.bot.cli].length > 0}>
        <Select
          small
          value={props.session.effort ?? NONE}
          options={effortChoices()}
          label={`${t.bot.effort}：${t.chat.tuneHint}`}
          lead={t.chat.effort}
          onChange={(effort) => tune({ effort: (effort || null) as Effort | null })}
        />
      </Show>
      <Select
        small
        value={props.session.permission ?? NONE}
        options={permissionChoices()}
        label={`${t.bot.permission}：${t.chat.tuneHint}`}
        onChange={(mode) => tune({ permission: (mode || null) as PermissionMode | null })}
      />
    </>
  );
}

export function Composer(props: {
  sessionId: string;
  cli: Cli;
  /** The session and its bot, for the choices in the bar. */
  session: Session;
  bot: Bot | undefined;
  busy: boolean;
  queue: Queued[];
  /** Whether the box takes the keyboard when it appears. */
  focus: boolean;
  /** Told when a message was sent for the session. */
  onSend: () => void;
}): JSX.Element {
  // A composer serves one session for its whole life.
  const sessionId = untrack(() => props.sessionId);
  const cli = untrack(() => props.cli);
  const text = () => content.views[sessionId]?.draft ?? "";
  const [unsent, setUnsent] = createSignal(false);
  const [tight, setTight] = createSignal(false);
  /** The messages that have not reached the machine and have waited a while. */
  const outgoing = createMemo(() => outbox.list.filter((sent) => sent.sessionId === sessionId && sent.shown));
  let box!: HTMLDivElement;
  let holder!: HTMLDivElement;
  let picker!: HTMLInputElement;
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
  // The skills and commands are asked for once, the first time a slash is typed.
  let wanted = false;
  createEffect(typed, (word) => {
    if (word === null || wanted || !SKILL_SIGN[cli]) return;
    wanted = true;
    query(sessionId, { kind: "extensions" }, "extensions")
      .then(({ extensions }) =>
        setSkills(
          extensions
            .filter((extension) => extension.kind !== "plugin" && extension.enabled)
            .map(({ name, description }) => {
              const call = `${SKILL_SIGN[cli]}${name}`;
              return { value: call, label: call, note: description };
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
    const side = SIDE.exec(message);
    // A side question takes no files along; they wait for the next message.
    const files = side ? [] : readyOf(sessionId);
    if ((!message && files.length === 0) || uploading(sessionId)) return;
    if (side) {
      if (!askSide(sessionId, side[1])) return setUnsent(true);
    } else {
      // A message goes out at once or waits for its machine; either way it is sent.
      prompt(sessionId, message, files);
      sentFiles(sessionId);
      props.onSend();
    }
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
  // A copied picture or file is pasted as an attachment. Text that comes
  // with a picture, as a spreadsheet's cells do, is pasted as text.
  const onPaste = (event: ClipboardEvent) => {
    const data = event.clipboardData;
    if (!data?.files.length || data.types.includes("text/plain")) return;
    event.preventDefault();
    attach(sessionId, data.files);
  };
  // A press on the bar's bare part is a press into the text.
  const onBar = (event: PointerEvent) => {
    if ((event.target as Element).closest("button, .choices")) return;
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
    // A pane beside others is as short of room as a phone.
    const watcher = new ResizeObserver(([entry]) => setTight(entry.contentRect.width < TIGHT));
    watcher.observe(box);
    return () => {
      watcher.disconnect();
      made.destroy();
    };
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
      <Show when={props.queue.length + outgoing().length > 0}>
        <ul class="queue">
          <For each={outgoing()} keyed={(sent) => sent.key}>
            {(sent) => (
              <li title={t.chat.outgoingHint}>
                <span class="muted">{t.chat.outgoing}</span>
                <span class="queue-text">{sent().text || sent().attachments.map((file) => file.name).join(", ")}</span>
                <IconButton icon="close" label={t.chat.unqueue} onClick={() => withdraw(sent().key)} />
              </li>
            )}
          </For>
          <For each={props.queue}>
            {(queued) => (
              <li>
                <span class="muted">{t.chat.queued}</span>
                <span class="queue-text">
                  {queued.text || queued.attachments.map((file) => file.name).join(", ")}
                </span>
                <Show when={queued.attachments.length > 0}>
                  <span class="queue-files muted" title={queued.attachments.map((file) => file.name).join("\n")}>
                    <Icon name="clip" />
                    {queued.attachments.length}
                  </span>
                </Show>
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
      <div class="composer-box" ref={box} onPaste={onPaste}>
        <PendingFiles sessionId={sessionId} />
        <div class="composer-text" ref={holder} />
        <div class="composer-bar" onPointerDown={onBar}>
          <IconButton icon="clip" label={t.attach.add} onClick={() => picker.click()} />
          <Show when={props.bot}>{(bot) => <Tune session={props.session} bot={bot()} tight={tight()} />}</Show>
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
            disabled={uploading(sessionId) || (!text().trim() && pendingOf(sessionId).length === 0)}
            onClick={send}
          >
            <Icon name="send" />
          </button>
        </div>
        <input
          ref={picker}
          type="file"
          multiple
          hidden
          onChange={(event) => {
            attach(sessionId, event.currentTarget.files);
            // The same file can be picked again.
            event.currentTarget.value = "";
          }}
        />
      </div>
    </div>
  );
}
