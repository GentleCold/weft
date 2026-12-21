import { snapshot, createEffect, createMemo, createSignal, For, onSettled, Show, untrack } from "solid-js";
import { Portal, type JSX } from "@solidjs/web";

import {
  canGuide, canPlan, completion, planPrompt, planTask, shortcut, slashMenu, suggestions,
} from "../lib/slash";
import { issue, runShortcut } from "../state/shortcuts";
import { goalAction } from "../lib/commands";
import { phone, touch } from "../lib/device";
import { createEditor, type Editor } from "../lib/editor";
import { pastPrompts } from "../lib/history";
import { createLoad } from "../lib/load";
import { allowed } from "../lib/notify";
import {
  EFFORTS, type Attachment, type Preset, type Cli, type Extension, type Queued, type SendMode, type Session,
} from "../proto";
import {
  attach, bindFiles, fileClipboard, filesIn, inlineMessage, type Message, orderedFiles, pendingOf,
  retry, restoreStashFiles, stashFiles,
} from "../state/attachments";
import { menuLayer } from "../state/back";
import { targetOf } from "../state/hub";
import { related } from "../state/related";
import {
  content,
  draftGuard,
  draftMachine,
  draftStored,
  fitsMessage,
  interrupt,
  prompt,
  defaultModel,
  modelEfforts,
  resend,
  sendNext,
  recallQueued,
  takeStash,
  readTail,
  extensions,
  extensionVersion,
  setDraft,
  unqueue,
  resolveDraft,
} from "../state/sessions";
import { reserve } from "../state/pairing";
import { deleteStash, restoreStash, saveStash } from "../state/stashes";
import { flushStashes, syncStash, tray, type TrayEntry } from "../state/stashSync";
import { savedCopies } from "../state/edits";
import { messageCopy, messagePreview, outbox, withdraw } from "../state/outbox";
import { t } from "../strings";
import { fileOf } from "../state/files";
import { confirm, fromPane, selected, setDialog, openPreview, switchRun, view } from "../state/ui";
import { PeerLink } from "./Delivery";
import { Stashes } from "./Stashes";
import { crossReferences, label, mentionable, referenceChoices, references, visit } from "../state/references";
import { Choices, type Choice, Select } from "./pick";
import { BusyDots, Button, CopyMessage, Icon, IconButton } from "./ui";

/** True once the system was asked whether this device may show notifications. */
let asked = false;

/** A box narrower than this has a short bar. */
const TIGHT = 560;

function inlineWidgets(sessionId: string, scope: string, saved: () => Attachment[], text: () => string) {
  const open = (marker: string, event: MouseEvent) => {
    const message = text();
    const images = widgets().filter((file) => file.image && message.includes(file.marker))
      .sort((left, right) => message.indexOf(left.marker) - message.indexOf(right.marker));
    const index = images.findIndex((file) => file.marker === marker);
    const slides = images.map((file) => file.path
      ? { path: file.path, label: file.name, name: file.name }
      : { url: file.image!, label: file.name,
          blob: pendingOf(scope).find((part) => part.marker === file.marker)?.file ?? undefined });
    if (index >= 0) openPreview({ kind: "image", sessionId, slides, index },
      (event.currentTarget as Element).querySelector("img"));
  };
  const read = (file: Attachment) => view({ kind: "file", sessionId, path: file.path, name: file.name });
  const attachments = createMemo(() => {
    const pending = pendingOf(scope);
    const local = pending.filter((item) => item.file || item.missingName).map((item) => ({
      key: item.key, marker: item.marker, name: item.file?.name ?? item.missingName!, image: item.url, path: item.attachment?.path, failed: !!item.problem,
      status: item.problem ? (item.file ? `${item.problem} · ${t.attach.retry}` : item.problem)
        : item.attachment ? "" : item.progress ? t.attach.uploading + " " + item.progress + "%" : t.attach.uploading,
      remove: t.attach.remove,
      open: (event: MouseEvent) => {
        if (item.problem) retry(scope, item.key);
        else if (item.url) open(item.marker, event);
        else if (item.attachment) read(item.attachment);
      },
    }));
    const remote = [...saved().filter((file) => file.marker && !pending.some((item) => item.marker === file.marker)),
      ...pending.flatMap((held) => !held.file && held.attachment ? [held.attachment] : [])];
    return [...local, ...remote.map((file) => {
      const preview = file.mime.startsWith("image/") && file.size <= 4 << 20 ? fileOf(sessionId, file.path) : null;
      const image = preview?.status === "ready" ? preview.file.url : null;
      return {
        marker: file.marker!, name: file.name, image, path: file.path, failed: false, status: "", remove: t.attach.remove,
        open: (event: MouseEvent) => image ? open(file.marker!, event) : read(file),
      };
    })];
  });
  const refs = createMemo(() => text().includes("@{") ? references(text()) : undefined);
  const widgets = createMemo(() => {
    const files = attachments();
    const markers = refs();
    if (!markers?.length) return files;
    const links = markers.map((ref) => ({
      at: ref.at, archived: "thread" in ref && !mentionable(sessionId, ref.thread),
      marker: ref.marker, name: label(sessionId, ref), image: null, path: undefined, failed: false, status: "",
      remove: t.thread.removeReference, open: "thread" in ref ? () => visit(sessionId, ref) : null,
    }));
    return [...files, ...links];
  });
  return widgets;
}

function Tune(props: {
  session: Session;
  cli: Cli;
  tight: boolean;
  planning: boolean;
  locked: boolean;
  onPlan: (enabled: boolean) => void;
}): JSX.Element {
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
    configured() || t.chat.modelPending(props.cli);
  const effort = () => props.session.effort ?? modelEfforts(props.session)?.current;
  const mode = () => props.planning ? t.item.plan : t.chat.normal;
  const title = () => [model(), effort() && t.chat.effort + " " + effort(),
    canPlan(props.cli) && t.chat.mode(mode()), t.session.change]
    .filter(Boolean).join(" · ");
  const compactModel = () => {
    const name = model();
    const family = /^(?:[^/]+\/)?claude-((?:opus|sonnet|haiku)-[\d.-]+?)(?:-20\d{6})?$/i.exec(name);
    return family?.[1] ?? name;
  };
  const summary = () => (
    <span class="preset-model">
      <span>{props.tight ? compactModel() : model()}</span>
      <Show when={effort()}>{(level) => <span class="preset-effort">· {level()}</span>}</Show>
    </span>
  );
  return (
    <Show when={canPlan(props.cli)} fallback={
      <button type="button" class="model-only" title={title()} aria-label={title()}
        onClick={() => switchRun(props.session)}>
        {summary()}<Icon name="down" />
      </button>
    }>
      <Select small value={props.planning ? "plan" : "default"} label={title()}
        lead={summary()} disabled={props.locked}
        options={[
          { value: "default", label: t.chat.normal, note: t.chat.normalNote },
          { value: "plan", label: t.item.plan, note: t.chat.planNote },
          { value: "model", label: t.chat.tune, note: [model(), effort()].filter(Boolean).join(" · ") },
        ]}
        onChange={(choice) => {
          if (choice === "model") switchRun(props.session);
          else props.onPlan(choice === "plan");
        }} />
    </Show>
  );
}

export function Composer(props: {
  sessionId: string;
  cli: Cli;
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
  const draft = () => history()?.text ?? content.views[sessionId]?.draft ?? "";
  // An empty mode selection is local. Once typing starts the draft carries
  // its mode across devices, stash retrieval, failed sends and queue edits.
  const [emptyPlan, setEmptyPlan] = createSignal<string>();
  const task = createMemo(() => canPlan(cli()) ? planTask(draft()) : undefined);
  const planning = () => task() !== undefined ||
    (!draft() && canPlan(cli()) && !!emptyPlan() && emptyPlan() === props.session.run_id);
  const text = () => task() ?? draft();
  const stopping = () => !!content.views[sessionId]?.stopping;
  const savedFiles = () => history()?.attachments ?? content.views[sessionId]?.draftFiles ?? [];
  const waiting = () => filesIn(sessionId, text()).some((file) => !file.attachment);
  const blocked = () => props.session.needs_access || !!content.views[sessionId]?.conflict ||
    !!content.views[sessionId]?.syncError;
  const waitForIdle = (value = draft()) => props.busy && cli() === "codex" && goalAction(value) === "resume";
  const disabled = () => !!editing() || blocked() || waiting() || !text().trim() || waitForIdle();
  const goalControl = () => props.busy && cli() === "codex" && !!goalAction(draft()) && !waitForIdle();
  const action = createMemo(() => shortcut(cli(), draft().trim()));
  const queueing = () => props.busy && !waitForIdle() && !goalControl() && !action();
  // Steering shares the current turn's permissions. A change of mode
  // needs a new turn even when the queue is empty.
  const canInsert = () => queueing() && !planning() && regularTurn();
  const automatic = () => canInsert() && !props.queue.length;
  const sendLabel = () => action() ? t.command.local[action()!.name] : goalControl() ? t.chat.goalNow :
    automatic() ? t.chat.insert : queueing() ? t.chat.queue : t.chat.send;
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
  const [inFence, setInFence] = createSignal(false);
  const [tight, setTight] = createSignal(false);
  const [shortHint, setShortHint] = createSignal(false);
  const saving = createMemo(() => outbox.saving.filter((sent) => sent.sessionId === sessionId));
  const outgoing = createMemo(() => outbox.list.filter((sent) => sent.sessionId === sessionId));
  const confirmed = createMemo(() => {
    const view = content.views[sessionId];
    return view?.confirmed?.filter((q) => !view.preview?.some((i) => i.id === q.key)) ?? [];
  });
  const [stashes, showStashes] = createSignal(false);
  const [stashing, setStashing] = createSignal(false);
  const [stashNotice, notice] = createSignal("");
  const reads = new AbortController();
  let stashButton!: HTMLButtonElement;
  let box!: HTMLDivElement;
  let holder!: HTMLDivElement;
  let picker!: HTMLInputElement;
  let editor: Editor | undefined;

  const [skills, setSkills] = createSignal<{ key: string; items: Extension[]; partial: boolean }>();
  const [shut, setShut] = createSignal(false);
  const [active, setActive] = createSignal(0);
  const typed = createMemo(() => history() ? null : completion(cli(), text()));
  const [mention, setMention] = createSignal<string>();
  const [focused, setFocused] = createSignal(false);
  const pickerRefs = referenceChoices(sessionId, () => focused() && !history() && !shut() ? mention() : undefined);
  const scope = () => cli() + ":" + props.session.run_id + ":" + extensionVersion(sessionId);
  const choosing = createMemo(() => typed() !== null && focused());
  const announced = () => {
    const view = content.views[sessionId];
    return view?.commandRun === props.session.run_id ? view.commands : undefined;
  };
  const levels = () => cli() === "agy" ? modelEfforts(props.session)?.levels ?? [] : EFFORTS[cli()];
  const catalog = createMemo(() => {
    if (!choosing()) return [];
    const inventory = skills()?.key === scope() ? skills() : undefined;
    return slashMenu(cli(), inventory?.partial ? undefined : announced(), inventory?.items, levels());
  });
  const matches = createMemo(() => {
    if (mention() !== undefined) return pickerRefs.options();
    const word = typed();
    return word === null ? [] : suggestions(catalog(), word, levels());
  });
  const offering = () => focused() && !editing() && !shut() && !history() &&
    (mention() !== undefined || matches().length > 0);
  createEffect(offering, (open) => open ? menuLayer(() => setShut(true)) : undefined);

  // A remote draft does not launch a CLI to look up completions. A
  // previous harness's delayed reply cannot populate this one's menu.
  let wanted = "";
  createEffect(() => [choosing() && !shut(), scope()] as const, ([open, key]) => {
    if (!open || wanted === key) return;
    wanted = key;
    extensions(sessionId).then(({ extensions, plugins_unavailable }) => {
      if (wanted !== key) return;
      setSkills({ key, items: extensions, partial: !!plugins_unavailable });
      if (plugins_unavailable) wanted = "";
    }).catch(() => { if (wanted === key) wanted = ""; });
  });

  // Keep just the current browsing position. The session already owns the
  // messages, so even on reload there is no second unencrypted history.
  let recent: Message[] = [];
  let cursor = -1;
  let before = 0;
  const tail = createMemo(() => readTail(sessionId, pastPrompts));
  const regularTurn = createMemo(() => readTail(sessionId, (items) => {
    const view = content.views[sessionId];
    const at = view?.turns.at(-1);
    return canGuide(cli(), at !== undefined && view ? items[at - view.start] : undefined);
  }));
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
      if (delta < 0 || !empty || draft() || savedFiles().length) return false;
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
  const edit = (value: string, plan = planning()) => {
    const files = history()?.attachments;
    leaveHistory();
    setRecallError("");
    notice("");
    setEmptyPlan(!value && plan ? props.session.run_id : undefined);
    setDraft(sessionId, value && plan ? planPrompt(cli(), value, announced()) : value, files);
    setUnsent("");
    setShut(false);
    setActive(0);
  };
  const stashBlocked = () => !!history() || !!editing() || blocked() || !!props.session.archived;
  const stashFailed = () => setUnsent(t.chat.stashFailed);
  const saved = createLoad((_, signal) => tray(sessionId, signal));
  const toggleStashes = () => {
    if (!stashes()) saved.reload();
    showStashes(!stashes());
  };
  const count = () => saved.data()?.filter((row) => row.owner === draftMachine(sessionId)).length ?? 0;
  const stashLabel = () => {
    const action = text() ? t.chat.stashDraft : t.chat.stashes;
    return count() ? action + " · " + t.chat.stashCount(count()) : action;
  };
  createEffect(() => [content.views[sessionId]?.loaded, props.session.run_id, props.focus,
    content.daemons[targetOf(sessionId)?.machineId ?? ""] === "online" &&
      !props.session.archived && !props.session.needs_access] as const, ([loaded, , , ready]) => {
    if (!loaded || !draftMachine(sessionId)) return saved.cancel();
    saved.reload();
    if (ready) void flushStashes(sessionId).then((changed) => {
      if (changed && holder.isConnected) saved.reload();
    }).catch(stashFailed);
  });
  onSettled(() => {
    window.addEventListener("focus", saved.reload);
    return () => window.removeEventListener("focus", saved.reload);
  });
  const applyStash = async (entry?: TrayEntry) => {
    const value = editor?.text();
    const owner = draftMachine(sessionId);
    if (stashBlocked() || stashing() || value === undefined || !owner) return;
    if (entry ? value.length > 0 : !value || value !== text()) return;
    const run = props.session.run_id;
    const current = fromPane();
    const unchanged = draftGuard(sessionId);
    setStashing(true);
    setUnsent("");
    notice("");
    try {
      if (entry?.local && !entry.local.sync) {
        // Device-only snapshots enter the shared composer only on explicit retrieval.
        const release = await reserve("weft.stash." + entry.local.key);
        if (!release) throw new Error("stash in use");
        try {
          const files = await restoreStash(entry.local, owner);
          if (!holder.isConnected || !current() || !unchanged() || stashBlocked() || owner !== draftMachine(sessionId) ||
              run !== props.session.run_id || !editor || editor.text() || text()) throw new Error("draft changed");
          restoreStashFiles(sessionId, files);
          setDraft(sessionId, entry.local.text, []);
          editor.setText(canPlan(cli()) ? planTask(entry.local.text) ?? entry.local.text : entry.local.text);
          editor.focus();
          showStashes(false);
          if (await draftStored(sessionId, [...files.keys()])) await deleteStash(entry.local);
          else notice(t.chat.stashChanged);
        } finally {
          await release();
        }
        return;
      }
      if (entry) {
        // A background delivery may already have retired the local bytes.
        // Only the daemon can tell whether this key can still be taken.
        if (entry.local) await syncStash(sessionId, entry.local).catch(() => {});
        if (owner !== entry.owner || targetOf(sessionId)?.machineId !== owner || !current() ||
            !unchanged() || stashBlocked() || editor?.text() ||
            !await takeStash(sessionId, run, entry.key)) throw new Error("draft changed");
        showStashes(false);
        if (current() && holder.isConnected) editor?.focus();
        return;
      }
      const source = draft();
      const saved = snapshot(savedFiles());
      const ready = orderedFiles(sessionId, source, saved);
      if (!fitsMessage(sessionId, source, ready ?? saved)) return;
      const files = await stashFiles(sessionId, owner, source, saved, reads.signal);
      const row = await saveStash(sessionId, owner, source, files);
      void syncStash(sessionId, row, ready).catch(() => {
        if (holder.isConnected && !editor?.text()) notice(t.chat.stashPending);
      });
      showStashes(false);
      if (!holder.isConnected || !current() || !unchanged() || stashBlocked() || owner !== draftMachine(sessionId) ||
          run !== props.session.run_id || editor?.text() !== value || text() !== value) {
        notice(t.chat.stashChanged);
        return;
      }
      setDraft(sessionId, "", []);
      editor.setText("");
      editor.focus();
    } catch {
      stashFailed();
    } finally {
      if (holder.isConnected) saved.reload();
      setStashing(false);
    }
  };
  const take = (choice: Choice) => {
    const word = mention();
    const value = choice.value + " ";
    if (word !== undefined) {
      if (choice.value === "/more") setActive(pickerRefs.more());
      else if (pickerRefs.options().some((row) => row.value === choice.value)) editor?.complete("@" + word, value);
      return;
    }
    editor?.setText(value);
    edit(value);
    editor?.focus();
  };
  const send = async (mode: SendMode = automatic() ? "steer" : "queue") => {
    if (editing() || blocked()) return;
    const prior = history();
    const input = editor?.text() ?? "";
    if (!input.trim()) return;
    const message = input === text() ? draft() : planning() ? planPrompt(cli(), input, announced()) : input;
    const command = message.trim();
    const files = orderedFiles(sessionId, message, savedFiles());
    if (waitForIdle(command)) return;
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
        levels().length ? "/effort " : "";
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
    const sent = prompt(sessionId, message, files, mode, !prior, undefined, remote.length ? remote : undefined);
    if (!sent) return;
    if (prior) leaveHistory();
    setEmptyPlan(undefined);
    if (!prior) editor?.setText("");
    if (!await sent || !holder.isConnected) return;
    props.onSend();
    // A turn is under way: the moment to ask for leave to say when it ends.
    if (!asked) void allowed(true);
    asked = true;
  };
  // While commands are on offer the keys that move in a list go to it.
  const onKey = (event: KeyboardEvent): boolean => {
    if (!offering() || (event.shiftKey && event.key !== "Tab") || event.isComposing || event.keyCode === 229) return false;
    const { key } = event;
    const count = matches().length;
    if (!count && key !== "Escape") return false;
    if (key === "Tab" && mention() !== undefined) setActive((at) => (at + (event.shiftKey ? count - 1 : 1)) % count);
    else if (key === "ArrowDown") setActive((at) => (at + 1) % count);
    else if (key === "ArrowUp") setActive((at) => (at + count - 1) % count);
    else if (key === "Tab" || key === "Enter" && mention() !== undefined) take(matches()[Math.min(active(), count - 1)]);
    else if (key === "Escape") { setShut(true); setMention(undefined); }
    else return false;
    return true;
  };
  const hint = () => planning() ? t.chat.planHint : shortHint() ? t.chat.messageHint :
    automatic() ? t.chat.placeholderInsert : props.busy ? t.chat.placeholderBusy : t.chat.placeholder;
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
      onFence: setInFence,
      onMention: setMention,
      onFocus: (next) => {
        setFocused(next);
        if (!next) setMention(undefined);
      },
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
    const watcher = new ResizeObserver((entries) => {
      for (const { target, contentRect } of entries) {
        if (target === box) setTight(contentRect.width < TIGHT);
        else setShortHint(contentRect.width < 208);
      }
    });
    watcher.observe(box);
    watcher.observe(holder);
    return () => {
      reads.abort();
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
      <Show when={stashNotice()}><p class="notice-line" role="status">{stashNotice()}</p></Show>
      <Show when={unsent()}>
        <p class="notice-line problem">{unsent()}</p>
      </Show>
      <Show when={props.queue.length + saving().length + outgoing().length + confirmed().length > 0}>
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
                <span class="queue-text">{messagePreview(sent())}</span>
                <Show when={sent().failed}>
                  <CopyMessage compact text={() => messageCopy(sent())} />
                  <Show when={sent().posted && !sent().moved && !sent().missingUpload}>
                    <span class="queue-warning">{t.chat.uncertain}</span>
                  </Show>
                  <Show when={sent().moved}><span class="queue-warning">{t.chat.moved}</span></Show>
                  <Show when={sent().review}><span class="queue-warning">{t.chat.checkTurn}</span></Show>
                  <Show when={sent().missingUpload}><span class="queue-warning">{t.attach.resend}</span></Show>
                  <Show when={!props.session.needs_access && !sent().missingUpload && !sent().notify}>
                    <IconButton icon="refresh" label={sent().during?.mode === "interrupt" ? t.chat.retryNormal : t.attach.retry}
                      onClick={async () => {
                        const { moved, key, machineId, during } = sent();
                        const source = props.session.run_id;
                        if (moved && !await confirm(t.chat.movedMessage, t.chat.moveMessage)) return;
                        if (during?.mode === "interrupt" && !await confirm(t.chat.retryNormal, t.attach.retry)) return;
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
          <For each={saving()} keyed={(entry) => entry.key}>
            {(entry) => <li aria-busy="true">
              <span class="queue-status">{t.context.saving}</span>
              <span class="queue-text">{messagePreview(entry())}</span>
            </li>}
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
        <Portal>
          <Choices completions anchor={box} input={editor?.input} label={t.chat.suggestions}
            choices={matches()} active={Math.min(active(), matches().length - 1)} onPick={take}
            caption={mention() === undefined ? t.cli[cli()] + " · " + t.command.prompt :
              matches().length ? t.thread.browse : t.thread.noMatches} />
        </Portal>
      </Show>
      <Show when={waitForIdle()}><p class="notice-line" role="status">{t.chat.resumeIdle}</p></Show>
      <Show when={recallError()}><p class="notice-line problem" role="alert">{recallError()}</p></Show>
      <div class="composer-box" ref={box}>
        <Show when={stashes()}>
          <Stashes id={sessionId} rows={saved} trigger={stashButton} hasDraft={!!text()} disabled={stashBlocked()}
            pending={stashing()} apply={applyStash} close={() => showStashes(false)} failed={stashFailed} />
        </Show>
        <div class="composer-text" inert={!!editing()} ref={holder} />
        <div class="composer-bar" data-plan={planning() || undefined} onPointerDown={onBar}>
          <IconButton icon="clip" label={t.attach.add} disabled={!!editing()} onClick={() => picker.click()} />
          <button type="button" class={{ "icon-btn": true, stash: true, marked: count() > 0 }}
            ref={stashButton} disabled={stashing() || stashBlocked()}
            aria-label={stashLabel()} title={stashLabel()}
            aria-expanded={stashes() ? "true" : "false"}
            onClick={() => text() ? void applyStash() : toggleStashes()}>
            <Show when={!stashing()} fallback={<BusyDots />}><Icon name="stash" /></Show>
          </button>
          <Tune session={props.session} cli={cli()} tight={tight()}
            planning={planning()} locked={!!editing() || blocked()}
            onPlan={(plan) => {
              const value = editor?.text() ?? text();
              if (value || draft()) edit(value, plan);
              else setEmptyPlan(plan ? props.session.run_id : undefined);
            }} />
          <span class="grow" />
          <Show when={editing()} fallback={
            <Show when={inFence()} fallback={
              <Show when={!tight() && !touch && !props.busy}><small class="send-hint">{t.chat.shortcuts}</small></Show>
            }>
              <button class="leave-fence" type="button" title={t.chat.leaveFenceKey} aria-label={t.chat.leaveFence}
                aria-keyshortcuts="Alt+Enter" onPointerDown={(event) => event.preventDefault()}
                onClick={() => editor?.leaveFence()}>
                <Icon name="leaveFence" />
                <span>{t.chat.leaveFence}</span>
              </button>
            </Show>
          }>
            <span class="delivery" role="status" aria-label={t.chat.recalling}>
              <BusyDots />
              <Show when={!tight()}><span>{t.chat.recalling}</span></Show>
            </span>
          </Show>
          <Show when={props.busy}>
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
            <Show when={canInsert()}>
              <button type="button" class="send wait-next" disabled={disabled()}
                aria-label={automatic() ? t.chat.queue : t.chat.insert} title={automatic() ? t.chat.queue : t.chat.insert}
                onClick={() => send(automatic() ? "queue" : "steer")}>
                <Icon name={automatic() ? "queue" : "insert"} />
              </button>
            </Show>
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
              <Icon name={automatic() ? "insert" : "queue"} />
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
    return mode === "steer" || mode === "interrupt" ? t.chat.waitingInsert : t.chat.queued;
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
      <span class="queue-text">{messagePreview(entry())}</span>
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
