import { Match, Switch, createEffect, createMemo, createSignal, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { clockTime } from "../lib/format";
import { createLoad } from "../lib/load";
import type { Note, NoteHead } from "../proto";
import { insertText } from "../state/attachments";
import { noteReference } from "../state/references";
import { hub, sessionOf, targetOf } from "../state/hub";
import { draftNote, dropNote, localNote, noteError, replacement, type LocalNote } from "../state/noteDraft";
import { editNote, query, reachable } from "../state/sessions";
import { closeThreadPanel, openNote, panelOf } from "../state/thread";
import { confirm } from "../state/ui";
import { t } from "../strings";
import { ArchiveNote } from "./ArchiveNote";
import { Markdown } from "./Markdown";
import { Button, BusyDots, CopyMessage, Icon, IconButton } from "./ui";

const warn = (cause: unknown) => {
  switch (cause instanceof Error ? cause.message : "") {
    case "note_conflict": return t.thread.conflict;
    case "note_too_large": return t.thread.large;
    case "note_limit": return t.thread.full;
    default: return t.thread.error;
  }
};

export function ThreadNote(props: { id: string; head?: NoteHead }): JSX.Element {
  const id = untrack(() => props.id);
  const current = createLoad(async (_, signal) => (await query(id, { kind: "note" }, "note", signal)).note);
  const old = createLoad(async (_, signal) =>
    (await query(id, { kind: "note", version: version() }, "note", signal)).note);
  const version = () => panelOf(id)?.version;
  const latest = () => current.data();
  const archived = () => !!sessionOf(id)?.archived;
  const draft = () => archived() ? undefined : localNote(id);
  const [action, mode] = createSignal<"edit" | "read" | "compare">(
    untrack(draft) ? "edit" : "read");
  const [archive, setArchive] = createSignal<Note>();
  const [saving, busy] = createSignal(false);
  const [problem, report] = createSignal("");
  const projects = createMemo(() => hub.projects.filter((p) => p.machine_id === targetOf(id)?.machineId));
  const fixed = () => version() !== undefined;
  const historical = () => fixed() && latest()?.version !== version();
  const doc = () => historical() ? old.data()?.version === version() ? old.data() : undefined : latest();
  const compared = () => action() === "compare";
  const text = () => (!fixed() && !compared() ? draft()?.text : undefined) ?? doc()?.text ?? "";
  const editing = () => !archived() && !fixed() && (action() === "edit" || action() === "read" && !text() && !draft());
  const conflict = () => !!draft() && !!latest() && draft()!.base !== latest()!.version;
  const patch = (values: Partial<LocalNote>) => {
    const note = latest();
    if (archived() || !draft() && !note) return;
    draftNote(id, { base: note?.version ?? 0, text: note?.text ?? "", ...draft(), ...values });
    report("");
  };

  createEffect(() => [props.head?.version, reachable(id)] as const, ([version, online]) => {
    if (!untrack(latest) || online && (version === undefined || untrack(latest)?.version !== version)) current.reload();
  });
  createEffect(() => historical() ? version() : undefined, (value) => {
    if (value !== undefined) old.reload();
    else old.cancel();
  });
  let editor: HTMLTextAreaElement | undefined;
  createEffect(() => (latest() || draft()) && !saving() && panelOf(id)?.addition, (clip) => {
    if (!clip) return;
    queueMicrotask(() => {
      if (panelOf(id)?.addition !== clip) return;
      patch({ text: [draft()?.text ?? latest()?.text, clip.text.trim()].filter(Boolean).join("\n\n"), source: clip.source });
      openNote(id);
      mode("edit");
    });
    requestAnimationFrame(() => {
      if (!editor?.isConnected) return;
      editor.selectionStart = editor.selectionEnd = editor.value.length;
      editor.scrollTop = editor.scrollHeight;
    });
  });

  const save = async () => {
    const base = latest();
    const local = draft();
    if (!base || saving() || fixed()) return;
    const mismatch = conflict();
    if (mismatch && (!compared() || !await confirm(t.thread.replaceConfirm, t.thread.replace))) return;
    if (archived() || fixed() || saving() || local !== draft() || base !== latest()) return;
    if (!local) return;
    busy(true);
    report("");
    try {
      const change = replacement(base, local);
      if (change.insert || change.remove) await editNote(id, change);
      if (draft() === local) dropNote(id);
      mode("read");
      if (panelOf(id)?.tab === "note" && !fixed() && !panelOf(id).addition) openNote(id);
      current.reload();
    } catch (cause) {
      report(warn(cause));
      if (warn(cause) === t.thread.conflict) current.reload();
    } finally { busy(false); }
  };

  const reset = async () => {
    const before = draft();
    if (await confirm(t.thread.confirmReset, t.thread.reset) && before === draft() && !saving()) {
      dropNote(id);
      mode("read");
      report("");
    }
  };
  const go = () => { openNote(id); mode(draft() ? "edit" : "read"); };

  createEffect(archived, (locked) => {
    if (locked) { setArchive(undefined); mode("read"); }
  });
  return <Show when={archived() || !archive()} fallback={
    <Show when={archive()} keyed>{(note) => <ArchiveNote id={id} note={note} projects={projects()} back={() => setArchive(undefined)} />}</Show>
  }>
    <header class="thread-tools note-tools">
      <Show when={fixed()} fallback={<Show when={!archived()}>
        <button class={{ active: editing() }} disabled={editing() && !text()}
          onClick={() => mode(editing() ? "read" : "edit")}>
          <Icon name="edit" />{editing() ? t.thread.preview : t.thread.edit}
        </button>
      </Show>}>
        <button onClick={() => go()}><Icon name="back" />{draft() ? t.thread.returnToEdit : t.thread.latest}</button>
      </Show>
    </header>
    <Show when={current.problem() || historical() && old.problem()}>
      <button class="thread-notice problem" onClick={() => current.problem() ? current.reload() : old.reload()}>
        {t.thread.loadError}<Icon name="refresh" />
      </button>
    </Show>
    <Show when={doc() || draft() && !fixed()} fallback={
      <Show when={current.busy() || old.busy()}><div class="thread-empty"><BusyDots /></div></Show>
    }>
      <Show when={editing()} fallback={
        <div class="thread-scroll note-preview">
          <Show when={archived() && !text()}><p class="hint">{t.thread.noNotes}</p></Show>
          <Markdown text={text()} sessionId={id} final />
        </div>
      }>
        <textarea class="note-editor" ref={editor} value={text()} readonly={saving()}
          aria-label={t.thread.note} placeholder={t.thread.initial}
          onInput={(e) => { mode("edit"); patch({ text: e.currentTarget.value }); }}
          onKeyDown={(e) => {
            if (e.key === "s" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void save(); }
          }} />
      </Show>
      <Show when={noteError(id) || problem() || conflict() && !fixed()}>
        <div class="thread-notice problem" role="alert">
          {noteError(id) ? t.thread.storage : problem() || t.thread.conflict}
          <Show when={conflict() && !fixed()}>
            <button onClick={() => mode(compared() ? "edit" : "compare")}>
              {compared() ? t.thread.returnToEdit : t.thread.compare}
            </button>
          </Show>
        </div>
      </Show>
      <footer class="thread-tools note-actions">
        <CopyMessage compact text={text} />
        <Show when={!archived()}>
          <Show when={doc()?.version && (fixed() || !draft())}>
            <IconButton icon="archive" label={t.article.title} onClick={() => setArchive(doc())} />
            <IconButton icon="quote" label={t.thread.referenceNote} onClick={() => {
              if (insertText(id, noteReference(id, doc()!.version) + " ")) closeThreadPanel(id);
              else report(t.thread.noInput);
            }} />
          </Show>
          <div class="thread-spacer" />
          <Show when={!fixed()}><Switch>
            <Match when={draft()}>
              <button onClick={reset} disabled={saving()}>{t.thread.reset}</button>
              <Button kind="primary" disabled={saving() || !latest() || conflict() && !compared()}
                onClick={() => void save()}>{saving() ? <BusyDots /> : conflict() ? t.thread.replace : t.thread.keep}</Button>
            </Match>
            <Match when={latest()?.version}>
              <time>{clockTime(latest()!.head.at)} · {t.thread.saved}</time>
            </Match>
          </Switch></Show>
        </Show>
      </footer>
    </Show>
  </Show>;
}
