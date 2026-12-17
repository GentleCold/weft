import { snapshot, createEffect, createMemo, createSignal, For, onSettled, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { completion, shortcut, sideQuestion, slashMenu, suggestions } from "../lib/slash";
import { issue, runShortcut } from "../state/shortcuts";
import { goalAction } from "../lib/commands";
import { phone, touch } from "../lib/device";
import { createEditor, type Editor } from "../lib/editor";
import { pastPrompts } from "../lib/history";
import { allowed } from "../lib/notify";
import { EFFORTS, type Attachment, type Preset, type Cli, type Effort, type Extension, type Queued, type SendMode, type Session } from "../proto";
import { attach, bindFiles, inlineMessage, type Message, fileClipboard, filesIn, orderedFiles, pendingOf, retry } from "../state/attachments";
import { menuLayer } from "../state/back";
import { targetOf, tuneSession } from "../state/hub";
import { related } from "../state/related";
import {
  askSide,
  content,
  interrupt,
  prompt,
  promptBoundary,
  defaultModel,
  resend,
  sendNext,
  recallQueued,
  readTail,
  extensions,
  extensionVersion,
  setDraft,
  unqueue,
  resolveDraft,
} from "../state/sessions";
import { savedCopies } from "../state/edits";
import { messageCopy, outbox, withdraw } from "../state/outbox";
import { t } from "../strings";
import { fileOf } from "../state/files";
import { confirm, fromPane, selected, setDialog, setZoomed, switchRun, view } from "../state/ui";
import { PeerLink } from "./Delivery";
import { address, crossReferences, label, mentionable, referenceChoices, references, visit } from "../state/references";
import { openSide } from "../state/thread";
import { Choices, type Choice, Select } from "./pick";
import { BusyDots, Button, CopyMessage, Icon, IconButton } from "./ui";

/** True once the system was asked whether this device may show notifications. */
let asked = false;

/** A box narrower than this has a short bar. */
const TIGHT = 560;

function inlineWidgets(sessionId: string, scope: string, saved: () => Attachment[], text: () => string) {
  const open = (marker: string) => {
    const message = text();
    const images = widgets().filter((file) => file.image && message.includes(file.marker))
      .sort((left, right) => message.indexOf(left.marker) - message.indexOf(right.marker));
    const index = images.findIndex((file) => file.marker === marker);
    const slides = images.map((file) => file.path
      ? { path: file.path, label: file.name, name: file.name }
      : { url: file.image!, label: file.name });
    if (index >= 0) setZoomed({ kind: "image", sessionId, slides, index });
  };
  const read = (file: Attachment) => view({ kind: "file", sessionId, path: file.path, name: file.name });
  const widgets = () => {
    const pending = pendingOf(scope);
    const local = pending.filter((item) => item.file || item.missingName).map((item) => ({
      key: item.key, marker: item.marker, name: item.file?.name ?? item.missingName!, image: item.url, path: item.attachment?.path, failed: !!item.problem,
      status: item.problem ? (item.file ? `${item.problem} · ${t.attach.retry}` : item.problem)
        : item.attachment ? "" : item.progress ? t.attach.uploading + " " + item.progress + "%" : t.attach.uploading,
      remove: t.attach.remove,
      open: () => {
        if (item.problem) retry(scope, item.key);
        else if (item.url) open(item.marker);
        else if (item.attachment) read(item.attachment);
      },
    }));
    const remote = [...saved().filter((file) => file.marker && !pending.some((item) => item.marker === file.marker)),
      ...pending.flatMap((held) => !held.file && held.attachment ? [held.attachment] : [])];
    const links = references(text()).map((ref) => ({
      at: ref.at, archived: !mentionable(sessionId, ref.thread),
      marker: ref.marker, name: label(sessionId, ref), image: null, path: undefined, failed: false, status: "",
      remove: t.thread.removeReference, open: () => visit(sessionId, ref),
    }));
    return [...local, ...links, ...remote.map((file) => {
      const preview = file.mime.startsWith("image/") && file.size <= 4 << 20 ? fileOf(sessionId, file.path) : null;
      const image = preview?.status === "ready" ? preview.file.url : null;
      return {
        marker: file.marker!, name: file.name, image, path: file.path, failed: false, status: "", remove: t.attach.remove,
        open: () => image ? open(file.marker!) : read(file),
      };
    })];
  };
  return widgets;
}

function Tune(props: { session: Session; preset: Preset; tight: boolean }): JSX.Element {
  const [configured, setConfigured] = createSignal<string | null>(null);
  const machine = () => targetOf(props.session.id)?.machineId;
  createEffect(
    () => !props.session.model && content.daemons[machine() ?? ""] === "online" && props.session.run_id,
    (run) => {
      setConfigured(null);
      if (!run) return;
      const id = untrack(() => props.session.id);
      let current = true;
      defaultModel(id)
        .then((model) => current && setConfigured(model))
        .catch(() => {});
      return () => { current = false; };
    },
  );
  const model = () => content.views[props.session.id]?.activeModel || props.session.model ||
    content.views[props.session.id]?.defaultModel ||
    configured() || t.chat.modelPending(props.preset.cli);
  const levels = () => EFFORTS[props.preset.cli];
  const compactModel = () => {
    const name = model();
    const family = /^(?:[^/]+\/)?claude-((?:opus|sonnet|haiku)-[\d.-]+?)(?:-20\d{6})?$/i.exec(name);
    return family?.[1] ?? name;
  };
  return (
    <>
      <button type="button" class="preset-model" title={model() + " · " + t.session.change}
        aria-label={model() + " · " + t.session.change} onClick={() => switchRun(props.session)}>
        <span class="mono">{props.tight ? compactModel() : model()}</span><Icon name="down" />
      </button>
      <Show when={levels().length > 0}>
        <Select
          small
          value={props.session.effort ?? ""}
          options={levels().map((value) => ({ value, label: value }))}
          label={`${t.chat.effort}：${t.chat.tuneHint}`}
          lead={props.tight ? undefined : t.chat.effort}
          onChange={(effort) => tuneSession(props.session.id, effort as Effort)}
        />
      </Show>
    </>
  );
}

export function Composer(props: {
  sessionId: string;
  cli: Cli;
  /** The session and its preset, for the choices in the bar. */
  session: Session;
  preset: Preset | undefined;
  busy: boolean;
  queue: Queued[];
  /** Whether the box takes the keyboard when it appears. */
  focus: boolean;
  /** Told when a message was sent for the session. */
  onSend: () => void;
  onRename: (title?: string) => void;
  onFork: () => boolean;
  onEditAnswer: (question: string, current: () => boolean) => void;
}): JSX.Element {
  // A composer serves one session for its whole life.
  const sessionId = untrack(() => props.sessionId);
  const cli = () => props.cli;
  const [history, showHistory] = createSignal<Message>();
  const text = () => history()?.text ?? content.views[sessionId]?.draft ?? "";
  const stopping = () => !!content.views[sessionId]?.stopping;
  const savedFiles = () => history()?.attachments ?? content.views[sessionId]?.draftFiles ?? [];
  const waiting = () => filesIn(sessionId, text()).some((file) => !file.attachment);
  const blocked = () => props.session.needs_access || !!content.views[sessionId]?.conflict ||
    !!content.views[sessionId]?.syncError;
  const waitForIdle = (value = text()) => props.busy && cli() === "codex" && goalAction(value) === "resume";
  const disabled = () => !!editing() || blocked() || waiting() || !text().trim() || waitForIdle();
  const goalControl = () => props.busy && cli() === "codex" && !!goalAction(text()) && !waitForIdle();
  const action = createMemo(() => shortcut(cli(), text().trim()));
  const queueing = () => props.busy && !waitForIdle() && !goalControl() && !action() &&
    sideQuestion(text()) === undefined;
  const automatic = () => queueing() && !props.queue.length;
  const guiding = () => automatic() && cli() === "codex" && !text().trimStart().startsWith("/");
  const sendLabel = () => action() ? t.command.local[action()!.name] : goalControl() ? t.chat.goalNow : guiding() ? t.chat.guideHint :
    automatic() ? t.chat.insertHint : queueing() ? t.chat.queue : t.chat.send;
  const [editing, setEditing] = createSignal("");
  const [recallError, setRecallError] = createSignal("");
  const recall = async (queued: Queued) => {
    if (editing() || queued.delivery === "steering") return;
    const caution = queued.delivery === "unconfirmed" ? t.chat.recallGuide : queued.route?.source ? t.chat.recallPeer
      : queued.route?.wake_at ? t.wake.recall : "";
    if (caution && !await confirm(caution, t.chat.editQueued)) return;
    if (!holder.isConnected) return;
    leaveHistory();
    const question = queued.reply?.question;
    const current = fromPane();
    setEditing(queued.id);
    setRecallError("");
    try {
      if (!await recallQueued(sessionId, snapshot(queued))) setRecallError(t.chat.queueChanged);
      else if (question && current()) props.onEditAnswer(question, current);
    } catch (error) {
      setRecallError(error instanceof Error && error.message === t.chat.draftStorage ? t.chat.draftStorage : t.chat.queueOffline);
    } finally {
      setEditing("");
      if (!question) requestAnimationFrame(() => {
        if (current() && holder.isConnected && selected() === sessionId && document.activeElement === document.body) editor?.focus();
      });
    }
  };
  const [unsent, setUnsent] = createSignal("");
  const [tight, setTight] = createSignal(false);
  /** The messages that have not reached the machine and have waited a while. */
  const pending = createMemo(() => outbox.list.filter((sent) => sent.sessionId === sessionId));
  const outgoing = createMemo(() => pending().filter((sent) => sent.shown));
  const confirmed = createMemo(() => {
    const view = content.views[sessionId];
    return view?.confirmed?.filter((q) => !view.preview?.some((i) => i.id === q.key)) ?? [];
  });
  let box!: HTMLDivElement;
  let holder!: HTMLDivElement;
  let picker!: HTMLInputElement;
  let editor: Editor | undefined;

  const [skills, setSkills] = createSignal<{ key: string; items: Extension[] }>();
  const [shut, setShut] = createSignal(false);
  const [active, setActive] = createSignal(0);
  const typed = createMemo(() => history() ? null : completion(cli(), text()));
  const [mention, setMention] = createSignal<string>();
  const [focused, setFocused] = createSignal(false);
  const threads = referenceChoices(sessionId, () => focused() && !history() && !shut() ? mention() : undefined);
  const scope = () => cli() + ":" + props.session.run_id + ":" + extensionVersion(sessionId);
  const choosing = createMemo(() => typed() !== null && focused());
  const announced = () => {
    const view = content.views[sessionId];
    return view?.commandRun === props.session.run_id ? view.commands : undefined;
  };
  const catalog = createMemo(() => choosing()
    ? slashMenu(cli(), announced(), skills()?.key === scope() ? skills()!.items : []) : []);
  const matches = createMemo(() => {
    if (mention() !== undefined) return threads.options();
    const word = typed();
    return word === null ? [] : suggestions(catalog(), word);
  });
  const offering = () => focused() && !editing() && !shut() && (mention() !== undefined || matches().length > 0);
  createEffect(offering, (open) => open ? menuLayer(() => setShut(true)) : undefined);

  // A remote draft does not launch a CLI to look up completions. A
  // previous harness's delayed reply cannot populate this one's menu.
  let wanted = "";
  createEffect(() => [choosing(), scope()] as const, ([open, key]) => {
    if (!open || wanted === key) return;
    wanted = key;
    extensions(sessionId).then(({ extensions }) => {
      if (wanted === key) setSkills({ key, items: extensions });
    }).catch(() => { if (wanted === key) wanted = ""; });
  });

  // Keep just the current browsing position. The session already owns the
  // messages, so even on reload there is no second unencrypted history.
  let recent: Message[] = [];
  let cursor = -1;
  let before = 0;
  const tail = createMemo(() => readTail(sessionId, pastPrompts));
  const prompts = related(sessionId, "prompts", () => tail().length < 10);
  const leaveHistory = () => {
    recent = [];
    cursor = -1;
    before = 0;
    showHistory(undefined);
  };
  // A conflict must show the actual local draft alongside the saved one.
  createEffect(() => {
    const state = content.views[sessionId];
    return [state?.remoteDraft, state?.conflict];
  }, leaveHistory);
  const browse = (delta: number, empty: boolean) => {
    if (waiting() || blocked() || editing()) return false;
    if (cursor < 0) {
      if (delta < 0 || !empty || text() || savedFiles().length) return false;
      recent = tail().map(({ body }) => inlineMessage(body));
      before = content.views[sessionId]?.start ?? 0;
    }
    if (cursor + delta >= recent.length && before && recent.length < 10) {
      for (const { ord, body } of pastPrompts(prompts.items(), before, 10 - recent.length)) {
        recent.push(inlineMessage(body));
        before = ord;
      }
    }
    if (cursor + delta < 0) leaveHistory();
    else if (recent[cursor + delta]) {
      cursor += delta;
      showHistory(recent[cursor]);
    } else return cursor >= 0;
    return true;
  };
  const edit = (value: string) => {
    const files = history()?.attachments;
    leaveHistory();
    setRecallError("");
    setDraft(sessionId, value, files);
    setUnsent("");
    setShut(false);
    setActive(0);
  };
  const browseThread = (path?: string) => {
    const word = mention();
    if (word === undefined) return false;
    if (path) threads.enter(path);
    else if (!threads.back()) return false;
    if (word && word !== "!") editor?.complete("@" + word, word.startsWith("!") ? "@!" : "@");
    setActive(0);
    return true;
  };
  const referenceBack = () => {
    const place = threads.place();
    return place ? { label: t.thread.up, place, onClick: () => browseThread() } : undefined;
  };
  const take = (choice: Choice) => {
    const value = choice.value === "@!" ? "@!" : choice.value + " ";
    const word = mention();
    if (word !== undefined && choice.value.startsWith("/")) {
      if (choice.value === "/more") setActive(Math.max(0, threads.more()));
      else browseThread(choice.value);
      return;
    }
    if (word !== undefined) return editor?.complete("@" + word, value);
    editor?.setText(value);
    edit(value);
    editor?.focus();
  };
  const authorize = async (targets: string[], source: string, expected?: Record<string, string>) => {
    if (targets.length > 16) { setUnsent(t.thread.notifyLimit); return; }
    const titles: string[] = [];
    const notify: Record<string, string> = {};
    for (const id of targets) {
      const thread = mentionable(sessionId, id);
      if (!thread || id === sessionId || expected && expected[id] !== thread.run_id) {
        setUnsent(t.thread.notifyChanged);
        return;
      }
      notify[id] = thread.run_id;
      titles.push(address(thread) + " · " + id.slice(0, 6));
    }
    if (!await confirm(t.thread.notifyConfirm(titles.join("」、「")), t.thread.allowNotify)) return;
    if (!holder.isConnected || blocked() || props.session.run_id !== source ||
      targets.some((id) => mentionable(sessionId, id)?.run_id !== notify[id])) {
      setUnsent(t.thread.notifyChanged);
      return;
    }
    return notify;
  };
  const send = async (mode: SendMode = automatic() ? "steer" : "queue") => {
    if (editing() || blocked()) return;
    const prior = history();
    const message = editor?.text() ?? "";
    const command = message.trim();
    const side = sideQuestion(command);
    const files = orderedFiles(sessionId, message, savedFiles());
    if (!command || waitForIdle(command)) return;
    if (side !== undefined && files?.length) return setUnsent(t.chat.sideFiles);
    const refs = references(message);
    const remote = crossReferences(props.session, refs);
    if (typeof remote === "string") return setUnsent(remote);
    if (!files) return setUnsent(waiting() ? "" : t.attach.unresolved);
    const problem = issue(cli(), command, files.length > 0, announced());
    if (problem) return setUnsent(problem);
    const local = shortcut(cli(), command);
    if (local) {
      if (refs.length) return setUnsent(t.command.noArgs(local.name));
      const next = local.name === "help" && !local.args ? "/" : local.name === "effort" && !local.args &&
        EFFORTS[cli()].length ? "/effort " : "";
      if (!next) {
        const failed = runShortcut(local, props);
        if (failed) return setUnsent(failed);
      }
      if (prior) leaveHistory();
      else {
        editor?.setText(next);
        edit(next);
        if (next) editor?.focus();
      }
      return;
    }
    if (side === "") {
      openSide(sessionId);
      if (prior) leaveHistory();
      else { editor?.setText(""); edit(""); }
      return;
    }
    if (side !== undefined) {
      if (!await askSide(sessionId, side)) return setUnsent(t.thread.sendFailed);
      if (holder.isConnected) openSide(sessionId);
      if (prior && history() === prior) leaveHistory();
      else if (!prior && editor?.text() === message && holder.isConnected) {
        editor.setText("");
        edit("");
      }
    } else {
      // Only a visible link confirmed here may grant a notification.
      // A quotation, automatic review or outbox retry cannot add peers.
      const targets = [...new Set(refs.filter((r) => r.notify).map((r) => r.thread))];
      let notify: Record<string, string> | undefined;
      if (targets.length) {
        const boundary = promptBoundary(sessionId, mode);
        notify = await authorize(targets, props.session.run_id);
        if (!notify) return;
        if (prior !== history() || editor?.text() !== message || boundary !== promptBoundary(sessionId, mode)) {
          return setUnsent(t.thread.notifyChanged);
        }
      }
      const sent = prompt(sessionId, message, files, mode, !prior, notify, remote.length ? remote : undefined);
      if (!sent) return;
      if (prior) leaveHistory();
      editor?.setText(prior ? content.views[sessionId]?.draft ?? "" : "");
      if (!await sent || !holder.isConnected) return;
      props.onSend();
    }
    // A turn is under way: the moment to ask for leave to say when it ends.
    if (!asked) void allowed(true);
    asked = true;
  };
  // While commands are on offer the keys that move in a list go to it.
  const onKey = (event: KeyboardEvent): boolean => {
    if (!offering() || event.shiftKey || event.isComposing) return false;
    const { key } = event;
    const count = matches().length;
    if (!count && key !== "Escape") return key === "Enter" || key === "Tab";
    if (key === "ArrowDown") setActive((at) => (at + 1) % count);
    else if (key === "ArrowUp") setActive((at) => (at + count - 1) % count);
    else if (key === "Tab" || key === "Enter" && mention() !== undefined) take(matches()[Math.min(active(), count - 1)]);
    else if (key === "Escape") { if (!browseThread()) setShut(true); }
    else return false;
    return true;
  };
  const hint = () => guiding() ? t.chat.placeholderGuide : automatic() ? t.chat.placeholderInsert :
    props.busy ? t.chat.placeholderBusy : t.chat.placeholder;
  // A press on the bar's bare part is a press into the text.
  const onBar = (event: PointerEvent) => {
    if (editing() || (event.target as Element).closest("button, .choices")) return;
    event.preventDefault();
    editor?.focus();
  };
  const widgets = inlineWidgets(sessionId, sessionId, savedFiles, text);
  createEffect(widgets, (files) => editor?.setFiles(files));
  onSettled(() => {
    const made = createEditor(holder, {
      text: untrack(text),
      placeholder: untrack(hint),
      onChange: edit,
      onMention: setMention,
      onSubmit: send,
      onFiles: (files) => { if (!editing()) attach(sessionId, files); },
      clipboard: fileClipboard(sessionId, sessionId, savedFiles),
      onKey,
      browse: !phone ? browse : undefined,
    });
    editor = made;
    const unbind = bindFiles(sessionId, made.insert, (prose) => !editing() && !blocked() && (!prose || !history()));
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
          <strong>{other().moved ? t.chat.movedDraft : t.chat.draftConflict}</strong>
          <pre class="command">{messageCopy(other()) || t.chat.emptyDraft}</pre>
          <footer class="form-foot">
            <Button disabled={props.session.needs_access} onClick={() => resolveDraft(sessionId, true)}>
              {other().moved ? t.chat.moveDraft : t.chat.keepLocal}
            </Button>
            <Button onClick={() => resolveDraft(sessionId, false)}>{t.chat.keepSaved}</Button>
          </footer>
        </section>}
      </Show>
      <Show when={savedCopies().some((copy) => copy.edit.id === sessionId)}>
        <div class="notice-line">
          <Button onClick={() => setDialog({ kind: "recovery" })}>{t.chat.otherDraft}</Button>
        </div>
      </Show>
      <Show when={unsent()}>
        <p class="notice-line problem">{unsent()}</p>
      </Show>
      <Show when={props.queue.length + outgoing().length + confirmed().length > 0}>
        <ul class="queue">
          <For each={confirmed()} keyed={(q) => q.key}>
            {(sent) => <li><span class="queue-status">{t.chat.received}</span>
              <span class="queue-text">{sent().text}</span></li>}
          </For>
          <For each={outgoing()} keyed={(sent) => sent.key}>
            {(sent) => (
              <li title={sent().failed ? t.chat.uncertain : sent().posted ? t.chat.sending : t.chat.outgoingHint}>
                <span class={sent().failed ? "problem" : "muted"}>
                  {sent().failed ? t.chat.failed : sent().posted ? t.chat.sending : t.chat.outgoing}
                </span>
                <span class="queue-text">{messageCopy(sent())}</span>
                <Show when={sent().failed}>
                  <CopyMessage compact text={() => messageCopy(sent())} />
                  <Show when={sent().posted && !sent().moved && !sent().missingUpload}>
                    <span class="queue-warning">{t.chat.uncertain}</span>
                  </Show>
                  <Show when={sent().moved}><span class="queue-warning">{t.chat.moved}</span></Show>
                  <Show when={sent().review}><span class="queue-warning">{t.chat.checkTurn}</span></Show>
                  <Show when={sent().missingUpload}><span class="queue-warning">{t.attach.resend}</span></Show>
                  <Show when={!props.session.needs_access && !sent().missingUpload}>
                    <IconButton icon="refresh" label={sent().during?.mode === "interrupt" ? t.chat.retryNormal : t.attach.retry}
                      onClick={async () => {
                        const { moved, key, machineId, during, notify } = sent();
                        const source = props.session.run_id;
                        if (moved && !await confirm(t.chat.movedMessage, t.chat.moveMessage)) return;
                        if (during?.mode === "interrupt" && !await confirm(t.chat.retryNormal, t.attach.retry)) return;
                        if (notify && !await authorize(Object.keys(notify), source, notify)) return;
                        if (holder.isConnected) resend(sessionId, key, machineId, cli(), source);
                      }} />
                  </Show>
                </Show>
                <IconButton icon="close" label={sent().posted ? t.chat.dismissSent : t.chat.unqueue} onClick={async () => {
                  const { key, posted } = sent();
                  if (!posted || await confirm(t.chat.dismissConfirm, t.chat.dismissSent)) withdraw(key, posted);
                }} />
                <Show when={sent().withdrawalFailed}>
                  <span role="alert" class="problem queue-warning">{t.chat.withdrawFailed}</span>
                </Show>
              </li>
            )}
          </For>
          <For each={props.queue} keyed={(item) => item.id}>
            {(queued, at) => <QueueEntry queued={queued()} session={props.session} busy={props.busy} first={at() === 0}
              editing={editing()} canEdit={queued().reply
                ? !props.session.needs_access && !content.views[sessionId]?.syncError : !waiting() && !blocked()}
              recall={recall} />}
          </For>
        </ul>
      </Show>
      <Show when={offering()}>
        <Choices anchor={box} input={editor?.input} label={t.chat.suggestions}
          choices={matches()} active={Math.min(active(), matches().length - 1)} onPick={take}
          back={referenceBack()}
          empty={threads.empty()}
          caption={mention() === undefined ? t.cli[cli()] + " · " + t.command.prompt : threads.caption()} />
      </Show>
      <Show when={waitForIdle()}><p class="notice-line" role="status">{t.chat.resumeIdle}</p></Show>
      <Show when={recallError()}><p class="notice-line problem" role="alert">{recallError()}</p></Show>
      <div class="composer-box" ref={box}>
        <div class="composer-text" inert={!!editing()} ref={holder} onFocusIn={() => setFocused(true)} onFocusOut={() => setFocused(false)} />
        <div class="composer-bar" onPointerDown={onBar}>
          <IconButton icon="clip" label={t.attach.add} disabled={!!editing()} onClick={() => picker.click()} />
          <Show when={props.preset}>{(preset) => <Tune session={props.session} preset={preset()} tight={tight()} />}</Show>
          <span class="grow" />
          <Show when={editing() || pending().some((sent) => !sent.shown)} fallback={
            <Show when={!tight() && !touch && !props.busy}><small class="send-hint">{t.chat.shortcuts}</small></Show>
          }>
            <span class="delivery" role="status"><BusyDots /><Show when={!tight()}>{editing() ? t.chat.recalling : t.chat.sending}</Show></span>
          </Show>
          <Show when={props.busy}>
            <Show when={text().trim() && queueing()}>
              <Show when={automatic()}>
                <button type="button" class="wait-next" title={t.chat.queue} aria-label={t.chat.queue}
                  disabled={disabled()} onClick={() => send("queue")}>{t.chat.queued}</button>
              </Show>
              <Show when={!automatic() || guiding()}>
                <button type="button" class="insert-next" title={t.chat.interruptAndSend}
                  aria-label={t.chat.interruptAndSend} disabled={disabled() || stopping()} onClick={() => send("interrupt")}>
                  {tight() ? t.chat.insert : t.chat.interruptAndSend}
                </button>
              </Show>
            </Show>
            <button
              type="button"
              class="send stop"
              title={stopping() ? t.chat.stopping : t.chat.stop}
              aria-label={stopping() ? t.chat.stopping : t.chat.stop}
              aria-busy={stopping() ? "true" : undefined}
              aria-disabled={stopping() ? "true" : undefined}
              onClick={() => interrupt(sessionId)}
            >
              <Show when={stopping()} fallback={<Icon name="stop" />}><BusyDots /></Show>
            </button>
          </Show>
          <button
            type="button"
            class={{ send: true, enqueue: queueing(), immediate: goalControl() }}
            title={sendLabel()}
            aria-label={sendLabel()}
            disabled={disabled()}
            onClick={() => send()}
          >
            <Show when={queueing()} fallback={<><Icon name={action() ? "forward" : "send"} />{goalControl() && t.chat.immediate}</>}>
              <Icon name={automatic() ? guiding() ? "steer" : "insert" : "queue"} />
              {automatic() ? guiding() ? t.chat.guide : t.chat.insert : t.chat.queued}
            </Show>
          </button>
        </div>
        <input
          ref={picker}
          disabled={!!editing()}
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

/** A guiding prompt is still in the queue until the engine confirms it.
 * Only an explicit recall can release an uncertain delivery. */
function QueueEntry(props: {
  queued: Queued;
  session: Session;
  busy: boolean;
  first: boolean;
  editing: string;
  canEdit: boolean;
  recall: (entry: Queued) => Promise<void>;
}) {
  const entry = () => props.queued;
  const id = () => props.session.id;
  const editing = () => props.editing === entry().id;
  const stopping = () => content.views[id()]?.stopping;
  const inserting = () => stopping()?.next === entry().id;
  const status = () => {
    if (editing()) return t.chat.recalling;
    if (inserting()) return t.chat.waitingInsert;
    const delivery = entry().delivery;
    if (delivery) return t.thread.status[delivery];
    if (!props.busy) return t.chat.paused;
    const mode = entry().route?.mode;
    return mode === "steer" ? t.chat.waitingGuide : mode === "interrupt" ? t.chat.waitingInsert : t.chat.queued;
  };
  return <li class={{ queued: true, editing: editing() }}>
    <div class="queue-message">
      <div class="queue-details">
        <span class="queue-status" role="status">{status()}</span>
        <Show when={entry().route?.wake_at}>
          <span class="wake-origin"><Icon name="wake" />{t.wake.scheduled}</span>
        </Show>
        <Show when={entry().route?.source}>
          {(source) => <PeerLink peer={source()} message={entry().id} sessionId={id()} />}
        </Show>
        <Show when={entry().effort && entry().effort !== props.session.effort}>
          <span class="muted" title={t.chat.effort}>{entry().effort}</span>
        </Show>
        <Show when={entry().attachments.length}>
          <span class="queue-files muted" title={entry().attachments.map((file) => file.name).join("\n")}>
            <Icon name="clip" />{entry().attachments.length}
          </span>
        </Show>
      </div>
      <span class="queue-text">{messageCopy(entry())}</span>
    </div>
    <div class="queue-actions">
      <Show when={entry().delivery !== "steering" && !inserting()} fallback={<BusyDots />}>
        <IconButton icon="edit" label={t.chat.editQueued} disabled={!!props.editing || !props.canEdit}
          onClick={() => void props.recall(entry())} />
        <Show when={!entry().delivery}>
          <Show when={props.busy} fallback={
            <IconButton icon="send" label={t.chat.sendNow} disabled={editing()} onClick={() => sendNext(id(), entry().id, true)} />
          }>
            <Show when={!props.first}>
              <IconButton icon="up" label={t.chat.sendNext} disabled={editing()} onClick={() => sendNext(id(), entry().id, false)} />
            </Show>
            <button type="button" class="insert-next" title={t.chat.interruptAndSend} aria-label={t.chat.interruptAndSend}
              disabled={editing() || !!stopping()} onClick={() => interrupt(id(), entry().id)}>{t.chat.insert}</button>
          </Show>
        </Show>
        <IconButton icon="close" label={t.chat.unqueue} disabled={editing()} onClick={() => unqueue(id(), entry().id)} />
      </Show>
    </div>
    <Show when={entry().delivery === "review"}>
      <span class="queue-warning" role="status">{t.wake.held}</span>
    </Show>
    <Show when={entry().delivery === "unconfirmed"}>
      <span class="queue-warning problem" role="alert">{t.chat.checkGuide}</span>
    </Show>
  </li>;
}
