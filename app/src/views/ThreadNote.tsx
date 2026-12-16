import { Match, Switch, createEffect, createMemo, createSignal, For, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { clockTime } from "../lib/format";
import { createLoad } from "../lib/load";
import { projectName } from "../lib/names";
import type { Note, NoteHead } from "../proto";
import { insertText } from "../state/attachments";
import { noteReference } from "../state/references";
import { hub, sessionOf, targetOf } from "../state/hub";
import { draftNote, dropNote, localNote, noteError, replacement, type LocalNote } from "../state/noteDraft";
import { editNote, query, reachable } from "../state/sessions";
import { closeThreadPanel, openNote, openSide, panelOf } from "../state/thread";
import { confirm, seek, select } from "../state/ui";
import { t } from "../strings";
import { ArchiveNote } from "./ArchiveNote";
import { Markdown } from "./Markdown";
import { NoteHistory } from "./NoteHistory";
import { organize } from "./organize";
import { Select } from "./pick";
import { Button, BusyDots, CopyMessage, Icon, IconButton } from "./ui";

export function NoteLinks(props: { id: string; head?: NoteHead; shared: NoteHead[] }) {
  const dirty = () => !sessionOf(props.id)?.archived && !!localNote(props.id);
  const shared = createMemo(() => props.shared.filter((n) => !sessionOf(n.thread)?.archived).map((note) => ({
    value: note.thread,
    label: note.title || t.thread.note,
    note: (sessionOf(note.thread)?.title || t.side.untitled) + " · v" + note.version,
    icon: "pin" as const,
  })));
  return <Show when={dirty() || props.head || shared().length}>
    <nav class="thread-notes" aria-label={t.thread.note}>
      <Show when={props.head || dirty()}>
        <button onClick={() => openNote(props.id)}>
          <Icon name="note" /><strong>{props.head?.title || t.thread.note}</strong>
          <small>{dirty() ? t.thread.draft : "v" + props.head?.version}</small>
        </button>
      </Show>
      <Show when={shared().length}>
        <Select small value="" label={t.thread.shared} options={shared()} find={t.thread.searchNotes}
          placeholder={t.thread.shared + " · " + shared().length} onChange={(thread) => {
            select(thread);
            openNote(thread);
          }} />
      </Show>
    </nav>
  </Show>;
}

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
  const [action, mode] = createSignal<"edit" | "read" | "history" | "share" | "compare">(
    untrack(draft) ? "edit" : "read");
  const [archive, setArchive] = createSignal<Note>();
  const [saving, busy] = createSignal(false);
  const [problem, report] = createSignal("");
  const projects = createMemo(() => hub.projects.filter((p) => p.machine_id === targetOf(id)?.machineId));
  const previous = () => version() !== undefined && latest()?.version !== version();
  const doc = () => previous() ? old.data()?.version === version() ? old.data() : undefined : latest();
  const compared = () => action() === "compare";
  const text = () => (!previous() && !compared() && action() !== "history" ? draft()?.text : undefined) ?? doc()?.text ?? "";
  const editing = () => !archived() && !previous() && (action() === "edit" || action() === "read" && !text() && !draft());
  const sharing = () => !archived() && action() === "share" && !previous();
  const conflict = () => !!draft() && !!latest() && draft()!.base !== latest()!.version;
  const pins = () => draft()?.projects ?? latest()?.head.projects ?? [];
  const patch = (values: Partial<LocalNote>) => {
    const note = latest();
    if (archived() || !draft() && !note) return;
    draftNote(id, { base: note?.version ?? 0, text: note?.text ?? "", ...draft(), ...values });
    report("");
  };

  createEffect(() => [props.head?.version, reachable(id)] as const, ([version, online]) => {
    if (!untrack(latest) || online && (version === undefined || untrack(latest)?.version !== version)) current.reload();
  });
  createEffect(() => previous() ? version() : undefined, (value) => {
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

  const save = async (restore?: Note) => {
    const base = latest();
    const local = draft();
    if (!base || saving()) return;
    const mismatch = conflict();
    if (restore) {
      if (local || !await confirm(t.thread.restoreConfirm(restore.version), t.thread.restore)) return;
    } else if (mismatch && (!compared() || !await confirm(t.thread.replaceConfirm, t.thread.replace))) return;
    if (archived() || saving() || local !== draft() || base !== latest()) return;
    const next = restore ? { base: base.version, text: restore.text,
      source: restore.revision?.source ?? undefined } : local;
    if (!next) return;
    busy(true);
    report("");
    try {
      const change = replacement(base, next);
      if (change.insert || change.remove || change.projects) await editNote(id, change);
      if (local && draft() === local) dropNote(id);
      mode("read");
      if (panelOf(id)?.tab === "note" && !panelOf(id).addition) openNote(id);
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
  const selectedText = () => {
    const field = editing() && editor;
    return field && field.selectionStart !== field.selectionEnd
      ? field.value.slice(field.selectionStart, field.selectionEnd) : text();
  };
  const toggle = (panel: "share" | "history") => mode(action() === panel ? draft() && !previous() ? "edit" : "read" : panel);
  const go = (version?: number) => { openNote(id, version); mode("read"); };
  const source = (item: string) => { closeThreadPanel(id); seek(id, item); };

  createEffect(archived, (locked) => {
    if (locked) { setArchive(undefined); mode("read"); }
  });
  return <Show when={archived() || !archive()} fallback={
    <Show when={archive()} keyed>{(note) => <ArchiveNote id={id} note={note} projects={projects()} back={() => setArchive(undefined)} />}</Show>
  }>
    <header class="thread-tools note-tools">
      <Show when={previous()} fallback={<Show when={!archived()}>
        <button class={{ active: editing() }} disabled={editing() && !text()}
          onClick={() => mode(editing() ? "read" : "edit")}>
          <Icon name="edit" />{editing() ? t.thread.preview : t.thread.edit}
        </button>
        <button class={{ active: sharing() }} onClick={() => toggle("share")}>
          <Icon name="pin" />{t.thread.share}
        </button>
      </Show>}>
        <button onClick={() => go()}><Icon name="back" />{draft() ? t.thread.returnToEdit : t.thread.latest}</button>
      </Show>
      <div class="thread-spacer" />
      <Show when={action() !== "history" && doc()?.version}><span class="thread-number">v{doc()!.version}</span></Show>
      <IconButton icon="history" label={t.thread.history} disabled={!latest()?.version}
        on={action() === "history"} onClick={() => toggle("history")} />
    </header>
    <Show when={sharing()}>
      <div class="thread-projects thread-scroll">
        <p>{t.thread.sharedIntro}</p>
        <For each={projects()} keyed={(p) => p.id}>{(p) => <label title={p().cwd}>
          <input type="checkbox" disabled={saving() || !latest()} checked={pins().includes(p().id)}
            onChange={(e) => patch({ projects: e.currentTarget.checked ? [...pins(), p().id] : pins().filter((x) => x !== p().id) })} />
          {projectName(p())}
        </label>}</For>
      </div>
    </Show>
    <Show when={action() === "history" && latest()}>{(note) =>
      <NoteHistory id={id} latest={note().version} note={doc()} selected={version()}
        show={(n) => openNote(id, n)} source={source} />}
    </Show>
    <Show when={current.problem() || previous() && old.problem()}>
      <button class="thread-notice problem" onClick={() => current.problem() ? current.reload() : old.reload()}>
        {t.thread.loadError}<Icon name="refresh" />
      </button>
    </Show>
    <Show when={doc() || draft() && !previous()} fallback={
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
      <Show when={noteError(id) || problem() || conflict() && !previous()}>
        <div class="thread-notice problem" role="alert">
          {noteError(id) ? t.thread.storage : problem() || t.thread.conflict}
          <Show when={conflict() && !previous()}>
            <button onClick={() => mode(compared() ? "edit" : "compare")}>
              {compared() ? t.thread.returnToEdit : t.thread.compare}
            </button>
          </Show>
        </div>
      </Show>
      <footer class="thread-tools note-actions">
        <CopyMessage compact text={text} />
        <Show when={!archived()}>
          <Show when={doc()?.version && (previous() || !draft())}>
            <IconButton icon="archive" label={t.article.title} onClick={() => setArchive(doc())} />
            <IconButton icon="quote" label={t.thread.referenceVersion} onClick={() => {
              if (insertText(id, noteReference(id, doc()!.version) + " ")) closeThreadPanel(id);
              else report(t.thread.noInput);
            }} />
          </Show>
          <Show when={text()}>
            <IconButton icon="side" label={t.thread.askSelection} onClick={() => openSide(id, selectedText())} />
            <Show when={editing()}>
              <IconButton icon="gather" label={t.thread.organize} onClick={() => {
                if (!organize(id, selectedText())) report(t.thread.noInput);
              }} />
            </Show>
          </Show>
          <div class="thread-spacer" />
          <Switch>
            <Match when={action() === "history" && draft()}>
              <Show when={!previous()}><button onClick={() => mode("edit")}>{t.thread.returnToEdit}</button></Show>
            </Match>
            <Match when={previous()}>
              <Button disabled={!!draft() || saving() || !doc()} onClick={() => void save(doc())}>{t.thread.restore}</Button>
            </Match>
            <Match when={draft()}>
              <button onClick={reset} disabled={saving()}>{t.thread.reset}</button>
              <Button kind="primary" disabled={saving() || !latest() || conflict() && !compared()}
                onClick={() => void save()}>{saving() ? <BusyDots /> : conflict() ? t.thread.replace : t.thread.keep}</Button>
            </Match>
            <Match when={latest()?.version}>
              <time>{clockTime(latest()!.head.at)} · {t.thread.saved}</time>
            </Match>
          </Switch>
        </Show>
      </footer>
    </Show>
  </Show>;
}
