import { snapshot, createEffect, createMemo, createSignal, For, onSettled, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { touch } from "../lib/device";
import { createEditor, type Editor } from "../lib/editor";
import { allowed } from "../lib/notify";
import { EFFORTS, type Attachment, type Bot, type Cli, type Effort, type Queued, type Session } from "../proto";
import { attach, bindFiles, dropPending, filesIn, orderedFiles, pendingOf, retry } from "../state/attachments";
import { models, targetOf, tuneSession, wantModels } from "../state/hub";
import {
  askSide,
  content,
  dismissSide,
  interrupt,
  prompt,
  query,
  resend,
  sendNext,
  editQueued,
  extensionVersion,
  setDraft,
  unqueue,
  resolveDraft,
} from "../state/sessions";
import { messageCopy, outbox, withdraw } from "../state/outbox";
import { t } from "../strings";
import { fileOf } from "../state/files";
import { setDialog, setZoomed, view } from "../state/ui";
import { Markdown } from "./Markdown";
import { Choices, type Choice, Select } from "./pick";
import { BusyDots, Button, CopyMessage, Dialog, Icon, IconButton } from "./ui";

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
  agy: [{ value: "/btw", label: "/btw", note: t.command.btw }],
};
/** How a skill or a command of the CLI's is called for by name. */
const SKILL_SIGN: Record<Cli, string> = { claude: "/", codex: "$", agy: "/" };

/** True once the system was asked whether this device may show notifications. */
let asked = false;

/** A box narrower than this has a short bar. */
const TIGHT = 560;

function preview(message: { text: string; attachments: Attachment[] }): string {
  let text = message.text;
  for (const file of message.attachments) {
    if (file.marker) text = text.replaceAll(file.marker, () => `【${file.name}】`);
  }
  return text || message.attachments.map((file) => file.name).join(", ");
}

function inlineWidgets(sessionId: string, scope: string, saved: () => Attachment[], text: () => string) {
  const open = (marker: string) => {
    const message = text();
    const images = widgets().filter((file) => file.image && message.includes(file.marker))
      .sort((left, right) => message.indexOf(left.marker) - message.indexOf(right.marker));
    const index = images.findIndex((file) => file.marker === marker);
    const slides = images.map((file) => ({ url: file.image!, label: file.name }));
    if (index >= 0) setZoomed({ kind: "image", sessionId, slides, index });
  };
  const widgets = () => {
    const local = pendingOf(scope).map((item) => ({
      marker: item.marker, name: item.file.name, image: item.url, failed: !!item.problem,
      status: item.problem ? `${item.problem} · ${t.attach.retry}` : item.attachment ? "" : t.attach.uploading,
      remove: t.attach.remove,
      open: () => item.problem ? retry(scope, item.key) : open(item.marker),
    }));
    const remote = saved().filter((file) => file.marker && !local.some((item) => item.marker === file.marker));
    return [...local, ...remote.map((file) => {
      const preview = file.mime.startsWith("image/") && file.size <= 4 << 20 ? fileOf(sessionId, file.path) : null;
      const image = preview?.status === "ready" ? preview.file.url : null;
      return {
        marker: file.marker!, name: file.name, image, failed: false, status: "", remove: t.attach.remove,
        open: () => image ? open(file.marker!) : view({ kind: "file", sessionId, path: file.path, name: file.name }),
      };
    })];
  };
  return widgets;
}

function Tune(props: { session: Session; bot: Bot; tight: boolean }): JSX.Element {
  const [configured, setConfigured] = createSignal<string | null>(null);
  const machine = () => targetOf(props.session.id)?.machineId;
  createEffect(
    () => content.daemons[machine() ?? ""] === "online" && props.session.id,
    (id) => {
      if (!id) return;
      let current = true;
      query(id, { kind: "model_default" }, "model_default")
        .then((reply) => current && setConfigured(reply.model))
        .catch(() => {});
      return () => { current = false; };
    },
  );
  const modelChoices = createMemo((): Choice[] => {
    const own = props.session.model;
    const reported = content.views[props.session.id]?.defaultModel;
    const usual = reported || configured();
    const available = new Set(props.bot.native_auth ? [] : models());
    if (own) available.add(own);
    return [
      { value: "", label: usual || t.chat.modelPending(props.bot.cli), note: t.chat.cliModel },
      ...Array.from(available, (id) => ({ value: id, label: id })),
    ];
  });
  const levels = () => EFFORTS[props.bot.cli];
  const tune = (change: Partial<Pick<Session, "model" | "effort">>) => {
    const { model, effort } = props.session;
    tuneSession(props.session.id, { model, effort, ...change });
  };
  return (
    <>
      <Select
        small
        value={props.session.model ?? ""}
        options={modelChoices()}
        label={`${t.chat.model}：${t.chat.tuneHint}`}
        find={t.chat.findModel}
        custom={(value) => ({ value, label: value, note: t.chat.useModel })}
        onOpen={() => { if (!props.bot.native_auth) wantModels(); }}
        onChange={(model) => tune({ model: model || null })}
      />
      <Show when={levels().length > 0}>
        <Select
          small
          value={props.session.effort ?? ""}
          options={levels().map((value) => ({ value, label: value }))}
          label={`${t.chat.effort}：${t.chat.tuneHint}`}
          lead={props.tight ? undefined : t.chat.effort}
          onChange={(effort) => tune({ effort: effort as Effort })}
        />
      </Show>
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
  const waiting = () => filesIn(sessionId, text()).some((file) => !file.attachment);
  const blocked = () => props.session.needs_access || !!content.views[sessionId]?.conflict;
  const disabled = () => blocked() || waiting() || !text().trim();
  const queueing = () => props.busy && !SIDE.test(text().trim());
  const [unsent, setUnsent] = createSignal(false);
  const [tight, setTight] = createSignal(false);
  /** The messages that have not reached the machine and have waited a while. */
  const pending = createMemo(() => outbox.list.filter((sent) => sent.sessionId === sessionId));
  const outgoing = createMemo(() => pending().filter((sent) => sent.shown));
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
  let wanted = -1;
  createEffect(() => [typed(), extensionVersion()] as const, ([word, version]) => {
    if (word === null || wanted === version || !SKILL_SIGN[cli]) return;
    wanted = version;
    setSkills(undefined);
    query(sessionId, { kind: "extensions" }, "extensions")
      .then(({ extensions }) =>
        wanted === version && setSkills(
          extensions
            .filter((extension) => extension.kind !== "plugin" && extension.enabled)
            .map(({ name, description }) => {
              const call = `${SKILL_SIGN[cli]}${name}`;
              return { value: call, label: call, note: description };
            }),
        ),
      )
      .catch(() => { if (wanted === version) wanted = -1; });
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
  const send = (insert = false) => {
    if (blocked()) return;
    const message = (editor?.text() ?? "").trim();
    const side = SIDE.exec(message);
    const files = orderedFiles(sessionId, message, content.views[sessionId]?.draftFiles ?? []);
    if (!message || !files) return;
    if (side && files.length) return setUnsent(true);
    if (side) {
      if (!askSide(sessionId, side[1])) return setUnsent(true);
    } else {
      // A message goes out at once or waits for its machine; either way it is sent.
      if (!prompt(sessionId, message, files, insert)) return;
      dropPending(sessionId);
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
    if (!offering() || event.shiftKey || event.isComposing) return false;
    const { key } = event;
    const count = matches().length;
    if (key === "ArrowDown") setActive((at) => (at + 1) % count);
    else if (key === "ArrowUp") setActive((at) => (at + count - 1) % count);
    else if (key === "Tab") take(matches()[Math.min(active(), count - 1)]);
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
  const widgets = inlineWidgets(sessionId, sessionId, () => content.views[sessionId]?.draftFiles ?? [], text);
  createEffect(widgets, (files) => editor?.setFiles(files));
  onSettled(() => {
    const made = createEditor(holder, {
      text: untrack(text),
      placeholder: untrack(hint),
      onChange: edit,
      onSubmit: send,
      onKey,
    });
    editor = made;
    const unbind = bindFiles(sessionId, made.insert);
    made.setFiles(untrack(widgets));
    if (!touch && props.focus) made.focus();
    // A pane beside others is as short of room as a phone.
    const watcher = new ResizeObserver(([entry]) => setTight(entry.contentRect.width < TIGHT));
    watcher.observe(box);
    return () => {
      unbind();
      watcher.disconnect();
      made.destroy();
    };
  });
  // The draft also changes when another device types.
  createEffect(text, (value) => editor?.setText(value));
  createEffect(hint, (value) => editor?.setPlaceholder(value));

  return (
    <div class="composer">
      <Show when={content.views[sessionId]?.conflict}>
        {(other) => <section class="side-note draft-conflict" role="alert">
          <strong>{t.chat.draftConflict}</strong>
          <pre class="command">{messageCopy(other()) || t.chat.emptyDraft}</pre>
          <footer class="form-foot">
            <Button onClick={() => resolveDraft(sessionId, true)}>{t.chat.keepLocal}</Button>
            <Button onClick={() => resolveDraft(sessionId, false)}>{t.chat.keepSaved}</Button>
          </footer>
        </section>}
      </Show>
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
              <li title={sent().failed ? t.chat.uncertain : sent().posted ? t.chat.sending : t.chat.outgoingHint}>
                <span class={sent().failed ? "problem" : "muted"}>
                  {sent().failed ? t.chat.failed : sent().posted ? t.chat.sending : t.chat.outgoing}
                </span>
                <span class="queue-text">{preview(sent())}</span>
                <Show when={sent().failed}>
                  <CopyMessage compact text={() => messageCopy(sent())} />
                  <Show when={!props.session.needs_access}>
                    <IconButton icon="refresh" label={sent().interrupt_turn ? t.chat.retryNormal : t.attach.retry}
                      onClick={() => resend(sessionId, sent().key)} />
                  </Show>
                </Show>
                <IconButton icon="close" label={t.chat.unqueue} onClick={() => withdraw(sent().key)} />
                <Show when={sent().withdrawalFailed}>
                  <span role="alert" class="problem queue-warning">{t.chat.withdrawFailed}</span>
                </Show>
              </li>
            )}
          </For>
          <For each={props.queue}>
            {(queued) => (
              <li class="queued">
                <span class="queue-status">{props.busy ? t.chat.queued : t.chat.paused}</span>
                <span class="queue-text">
                  {preview(queued)}
                </span>
                <Show when={queued.attachments.length > 0}>
                  <span class="queue-files muted" title={queued.attachments.map((file) => file.name).join("\n")}>
                    <Icon name="clip" />
                    {queued.attachments.length}
                  </span>
                </Show>
                <IconButton icon="edit" label={t.chat.editQueued}
                  onClick={() => setDialog({ kind: "queue", sessionId, entry: snapshot(queued) })} />
                <Show when={props.busy} fallback={
                  <IconButton icon="send" label={t.chat.sendNow} onClick={() => sendNext(sessionId, queued.id, true)} />
                }>
                  <Show when={props.queue[0]?.id !== queued.id}>
                    <IconButton icon="up" label={t.chat.sendNext} onClick={() => sendNext(sessionId, queued.id, false)} />
                  </Show>
                </Show>
                <Show when={props.busy}>
                  <button type="button" class="insert-next" title={t.chat.interruptAndSend} aria-label={t.chat.interruptAndSend}
                    onClick={() => interrupt(sessionId, queued.id)}>{t.chat.insert}</button>
                </Show>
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
        <div class="composer-text" ref={holder} />
        <div class="composer-bar" onPointerDown={onBar}>
          <IconButton icon="clip" label={t.attach.add} onClick={() => picker.click()} />
          <Show when={props.bot}>{(bot) => <Tune session={props.session} bot={bot()} tight={tight()} />}</Show>
          <span class="grow" />
          <Show when={pending().some((sent) => !sent.shown)} fallback={
            <Show when={!tight() && !touch && !props.busy}><small class="send-hint">{t.chat.shortcuts}</small></Show>
          }>
            <span class="delivery" role="status"><BusyDots /><Show when={!tight()}>{t.chat.sending}</Show></span>
          </Show>
          <Show when={props.busy}>
            <Show when={text().trim() && queueing()}>
              <button type="button" class="insert-next" title={t.chat.interruptAndSend}
                aria-label={t.chat.interruptAndSend} disabled={disabled()} onClick={() => send(true)}>
                {tight() ? t.chat.insert : t.chat.interruptAndSend}
              </button>
            </Show>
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
            class={{ send: true, enqueue: queueing() }}
            title={queueing() ? t.chat.queue : t.chat.send}
            aria-label={queueing() ? t.chat.queue : t.chat.send}
            disabled={disabled()}
            onClick={() => send()}
          >
            <Show when={queueing()} fallback={<Icon name="send" />}>{t.chat.queued}</Show>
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

export function QueueEditor(props: { sessionId: string; entry: Queued; close: () => void }): JSX.Element {
  const entry = untrack(() => props.entry);
  const sessionId = untrack(() => props.sessionId);
  const scope = `${sessionId}:${entry.id}`;
  const existing = entry.attachments.map((file, index) => ({
    ...file, marker: file.marker || `【${file.name} · ${index + 1}】`,
  }));
  const original = entry.text + existing.filter((file) => !entry.text.includes(file.marker)).map((file) => file.marker).join("");
  const [text, setText] = createSignal(original);
  const [error, setError] = createSignal("");
  const [saving, setSaving] = createSignal(false);
  const waiting = () => filesIn(scope, text()).some((file) => !file.attachment);
  let holder!: HTMLDivElement;
  let picker!: HTMLInputElement;
  let editor: Editor | undefined;
  const widgets = inlineWidgets(sessionId, scope, () => existing, text);
  const save = async () => {
    const message = editor?.text().trim() ?? "";
    const remaining = orderedFiles(scope, message, existing);
    if (!message || saving() || !remaining) return;
    setSaving(true);
    try {
      const saved = await editQueued(sessionId, entry, message, remaining);
      if (!editor) return;
      if (saved) props.close();
      else setError(t.chat.queueChanged);
    } catch {
      if (editor) setError(t.chat.queueOffline);
    } finally {
      if (editor) setSaving(false);
    }
  };
  createEffect(widgets, (files) => editor?.setFiles(files));
  onSettled(() => {
    const made = createEditor(holder, {
      text: original, placeholder: t.chat.editQueued, onChange: setText, onSubmit: () => void save(),
    });
    editor = made;
    made.setFiles(untrack(widgets));
    const unbind = bindFiles(scope, made.insert);
    made.focus();
    return () => { editor = undefined; unbind(); dropPending(scope); made.destroy(); };
  });
  return (
    <Dialog title={t.chat.editQueued} onClose={props.close}>
      <div class="form">
        <div class="composer-box" inert={saving()} onPaste={(event) => {
          if (event.clipboardData?.files.length && !event.clipboardData.types.includes("text/plain")) {
            event.preventDefault();
            attach(scope, event.clipboardData.files, sessionId);
          }
        }}>
          <div class="composer-text" ref={holder} />
        </div>
        <Show when={error()}><p class="problem" role="alert">{error()}</p></Show>
        <footer class="form-foot">
          <IconButton icon="clip" label={t.attach.add} disabled={saving()} onClick={() => picker.click()} />
          <input type="file" multiple hidden disabled={saving()} ref={picker} onChange={() => {
            attach(scope, picker.files, sessionId);
            picker.value = "";
          }} />
          <span class="grow" />
          <Button onClick={props.close}>{t.common.cancel}</Button>
          <Button onClick={save} kind="primary" disabled={saving() || !text().trim() || waiting()}>{t.bot.save}</Button>
        </footer>
      </div>
    </Dialog>
  );
}
