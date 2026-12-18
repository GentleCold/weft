import { Match, Switch, createEffect, createSignal, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { clockTime } from "../lib/format";
import { createLoad } from "../lib/load";
import { sessionOf, targetOf } from "../state/hub";
import { draftNote, dropNote, localNote, noteError, replacement, type LocalNote } from "../state/noteDraft";
import { content, editNote, query, reachable } from "../state/sessions";
import { confirm } from "../state/ui";
import { t } from "../strings";
import { Markdown } from "./Markdown";
import { Button, BusyDots, Icon } from "./ui";

const warn = (cause: unknown) => {
  switch (cause instanceof Error ? cause.message : "") {
    case "note_conflict": return t.thread.conflict;
    case "note_too_large": return t.thread.large;
    case "note_limit": return t.thread.full;
    default: return t.thread.error;
  }
};

export function ThreadNote(props: { id: string }): JSX.Element {
  const id = untrack(() => props.id);
  const current = createLoad(async (_, signal) => (await query(id, { kind: "note" }, "note", signal)).note);
  const latest = () => current.data();
  const archived = () => !!sessionOf(id)?.archived;
  const draft = () => archived() ? undefined : localNote(id);
  const [comparing, compare] = createSignal(false);
  const [saving, busy] = createSignal(false);
  const [problem, report] = createSignal("");
  const text = () => (!comparing() ? draft()?.text : undefined) ?? latest()?.text ?? "";
  const conflict = () => !!draft() && !!latest() && draft()!.base !== latest()!.version;
  const patch = (values: Partial<LocalNote>) => {
    const note = latest();
    if (archived() || !draft() && !note) return;
    draftNote(id, { base: note?.version ?? 0, text: note?.text ?? "", ...draft(), ...values });
    report("");
  };

  createEffect(() => {
    const machine = targetOf(id)?.machineId;
    return machine && reachable(id) ? content.notes[machine] ?? 0 : undefined;
  }, (revision) => {
    if (revision !== undefined || !untrack(latest)) current.reload();
  });

  const save = async () => {
    const base = latest();
    const local = draft();
    if (!base || saving()) return;
    const mismatch = conflict();
    if (mismatch && (!comparing() || !await confirm(t.thread.replaceConfirm, t.thread.replace))) return;
    if (archived() || saving() || local !== draft() || base !== latest()) return;
    if (!local) return;
    busy(true);
    report("");
    try {
      const change = replacement(base, local);
      if (change.insert || change.remove) {
        const version = await editNote(id, change);
        if (latest() === base) {
          current.replace({ version, head: { ...base.head, version, at: Date.now() }, text: local.text });
        }
      }
      if (draft() === local) dropNote(id);
      compare(false);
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
      compare(false);
      report("");
    }
  };
  return <>
    <Show when={current.problem()}>
      <button class="thread-notice problem" onClick={current.reload}>
        {t.thread.loadError}<Icon name="refresh" />
      </button>
    </Show>
    <Show when={latest() || draft()} fallback={
      <Show when={current.busy()}><div class="thread-empty"><BusyDots /></div></Show>
    }>
      <Show when={!archived() && !comparing()} fallback={
        <div class="thread-scroll note-preview">
          <Show when={archived() && !text()}><p class="hint">{t.thread.noNotes}</p></Show>
          <Markdown text={text()} sessionId={id} final />
        </div>
      }>
        <textarea class="note-editor" value={text()} readonly={saving()}
          aria-label={t.thread.note} placeholder={t.thread.initial}
          onInput={(e) => patch({ text: e.currentTarget.value })}
          onKeyDown={(e) => {
            if (e.key === "s" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void save(); }
          }} />
      </Show>
      <Show when={noteError(id) || problem() || conflict()}>
        <div class="thread-notice problem" role="alert">
          {noteError(id) ? t.thread.storage : problem() || t.thread.conflict}
          <Show when={conflict()}>
            <button onClick={() => compare(!comparing())}>
              {comparing() ? t.thread.returnToEdit : t.thread.compare}
            </button>
          </Show>
        </div>
      </Show>
      <Show when={!archived()}>
        <footer class="thread-tools note-actions">
          <div class="thread-spacer" />
          <Switch>
            <Match when={draft()}>
              <button onClick={reset} disabled={saving()}>{t.thread.reset}</button>
              <Button kind="primary" disabled={saving() || !latest() || conflict() && !comparing()}
                onClick={() => void save()}>{saving() ? <BusyDots /> : conflict() ? t.thread.replace : t.thread.keep}</Button>
            </Match>
            <Match when={latest()?.version}>
              <time>{clockTime(latest()!.head.at)} · {t.thread.saved}</time>
            </Match>
          </Switch>
        </footer>
      </Show>
    </Show>
  </>;
}
