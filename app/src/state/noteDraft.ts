// Unsaved notes are device-local. Keep edits from separate windows
// independent until the daemon accepts one of them against its base.
import { createSignal } from "solid-js";

import { writeEdit } from "../lib/cache";
import { open, seal } from "../lib/credentials";
import type { Note, NoteEdit } from "../proto";
import { profileKey, reserve } from "./pairing";

export interface LocalNote {
  base: number;
  text: string;
  source?: string;
  projects?: string[];
}

interface Slot {
  id: string;
  key: string;
  revision: number;
  unlock: ReturnType<typeof reserve>;
  value?: LocalNote;
  saved?: LocalNote;
  failed?: boolean;
  pending?: Promise<void>;
}

const [records, update] = createSignal(new Map<string, Slot[]>());
const context = (id: string, key: string) => JSON.stringify([profileKey("weft.note"), id, key]);
const saving = new Set<Slot>();
export const localNote = (id: string) => records().get(id)?.[0]?.value;
export const noteError = (id: string) => records().get(id)?.[0]?.failed;
export const hasNoteDrafts = () => !!records().size;
export const notesSafe = () => !saving.size && [...records().values()].every((list) => list.every((s) => s.value === s.saved));

function change(id: string, fn: (current: Slot[]) => Slot[]) {
  update((held) => {
    const result = new Map(held);
    const slots = fn(result.get(id) ?? []);
    if (slots.length) result.set(id, slots);
    else result.delete(id);
    return result;
  });
}

export async function restoreNote(id: string, key: string, revision: number, sealed: string, release: () => Promise<void>) {
  const value: LocalNote = JSON.parse(await open(context(id, key), sealed));
  change(id, (list) => [...list, { key, id, revision, value, saved: value, unlock: Promise.resolve(release) }]);
}

async function store(slot: Slot) {
  const { key, id } = slot;
  const unlock = await slot.unlock;
  if (!unlock) throw new Error("note in use");
  while (slot.saved !== slot.value) {
    const { value, revision } = slot;
    const sealed = value && await seal(context(id, key), JSON.stringify(value));
    if (!await writeEdit(key, revision, (table) => {
      if (sealed) table.put({ kind: "note", key, id, revision: revision + 1, at: Date.now(), sealed }, key);
      else table.delete(key);
    })) throw new Error("note changed");
    slot.revision++;
    slot.saved = value;
  }
  if (!slot.value) await unlock();
}

function write(slot: Slot) {
  if (slot.pending) return;
  saving.add(slot);
  slot.failed = false;
  slot.pending = store(slot).catch(() => {
    slot.failed = true;
    change(slot.id, (list) => list);
  }).finally(() => {
    slot.pending = undefined;
    saving.delete(slot);
    if (!slot.failed && slot.saved !== slot.value) write(slot);
  });
}

export function draftNote(id: string, value: LocalNote) {
  change(id, (list) => {
    const key = list[0]?.key ?? crypto.randomUUID();
    const slot = list[0] ?? { id, key, revision: 0, unlock: reserve("weft.edit." + key) };
    slot.value = value;
    write(slot);
    return [slot, ...list.slice(1)];
  });
}

export function dropNote(id: string, all = false) {
  if (!records().has(id)) return;
  change(id, (list) => {
    for (const slot of all ? list : list.slice(0, 1)) {
      slot.value = undefined;
      write(slot);
    }
    return all ? [] : list.slice(1);
  });
}

// Count Unicode scalar positions without allocating two arrays of all
// characters. A replacement must not split a supplementary character.
export function replacement(note: Note, draft: LocalNote): NoteEdit {
  const old = note.text;
  const next = draft.text;
  let start = 0, first = 0;
  while (first < old.length && old.codePointAt(first) === next.codePointAt(first)) {
    first += old.codePointAt(first)! > 65535 ? 2 : 1;
    start++;
  }
  let end = old.length, last = next.length;
  while (end > first && last > first && old.charCodeAt(end - 1) === next.charCodeAt(last - 1)) {
    end--;
    last--;
  }
  if (end < old.length && /[\uDC00-\uDFFF]/.test(old[end])) { end++; last++; }
  let remove = 0;
  for (let n = first; n < end; n += old.codePointAt(n)! > 65535 ? 2 : 1) remove++;
  return { start, remove, base: note.version, insert: next.slice(first, last), source: draft.source,
    projects: draft.projects };
}
