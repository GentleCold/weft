import { createEffect, createMemo, createSignal, untrack } from "solid-js";

import type { NoteHead } from "../proto";
import { sessionOf, targetOf } from "./hub";
import { ask, content, type Target } from "./sessions";

// A directory of titles and versions only. Multiple visible threads share
// one request. Scope it to the current authorization, including reconnects.
const indexes = new WeakMap<Target, { revision: number; value: Promise<NoteHead[]> }>();
const empty: NoteHead[] = [];

export function noteIndex(target: Target, revision: number) {
  const entry = indexes.get(target);
  if (entry?.revision === revision) return entry.value;
  const value = ask(target, { kind: "notes" }, "notes").then((reply) => reply.notes);
  indexes.set(target, { revision, value });
  void value.catch(() => { if (indexes.get(target)?.value === value) indexes.delete(target); });
  return value;
}

export function followNotes(id: string, machine: () => string | undefined) {
  const [list, show] = createSignal<{ target: Target; heads: NoteHead[] }>();
  createEffect(() => {
    const owner = machine();
    if (owner && content.daemons[owner] === "online") {
      return { owner, revision: content.notes[owner] ?? 0 };
    }
  }, (load) => {
    if (!load) return;
    // A fresh tunnel always publishes a notes revision. Resolve its
    // live grant here so an address change cannot read the old status.
    const { owner, revision } = load;
    const target = untrack(() => targetOf(id));
    if (!target?.online || target.machineId !== owner) return;
    let stale = false;
    void noteIndex(target, revision).then((heads) => {
      if (!stale && target.valid?.()) show({ target, heads });
    }).catch(() => {});
    return () => { stale = true; };
  });
  const heads = () => list()?.target === targetOf(id) ? list()?.heads ?? empty : empty;
  const own = createMemo(() => heads().find((entry) => entry.thread === id));
  const shared = createMemo(() => {
    const project = sessionOf(id)?.project_id;
    if (!project) return empty;
    return heads().filter((entry) => entry.thread !== id && entry.projects.includes(project) &&
      !!sessionOf(entry.thread) && targetOf(entry.thread) === targetOf(id));
  });
  return { own, shared };
}
