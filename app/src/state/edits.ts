// Unacknowledged edits survive reloads and loss of access to the daemon.
// Store file bytes separately so a keystroke never rewrites a whole upload.
import { createSignal } from "solid-js";
import { editFile, savedEdits, writeEdit } from "../lib/cache";
import { type DeviceReader, openBytes, seal, sealBytes } from "../lib/credentials";
import { UPLOAD_LIMIT, type Attachment } from "../proto";
import { profileKey, reserve } from "./pairing";
import { notesSafe, restoreNote } from "./noteDraft";
import { restoreAnswer } from "./answers";

export interface UploadRef {
  marker: string;
  /** Secret mapping inside the encrypted draft. Never index a file by its visible name. */
  address?: string;
  name: string;
  type: string;
  upload?: string;
  size?: number;
}

export interface Edit {
  id: string;
  owner: string;
  origin: string;
  base?: string;
  sending?: string;
  shared?: boolean;
  conflict?: boolean;
  text: string;
  files: Attachment[];
  waiting: UploadRef[];
}

interface Slot {
  key: string;
  revision: number;
  release: ReturnType<typeof lock>;
  edit: Edit;
  stored?: Edit;
  incomplete: Set<string>;
  staged: Map<string, File>;
  retry?: Set<string>;
  saving?: Promise<void>;
  retired?: boolean;
}

const context = (key: string, marker = "") => JSON.stringify([profileKey("weft.edit"), key, marker]);
const lock = (key: string) => reserve("weft.edit." + key);
const current = new Map<string, Slot>();
const [copies, setCopies] = createSignal<Slot[]>([]);
export { copies as savedCopies };

// Two windows can type offline in the same session. Recover the latest
// unclaimed edit, keeping each additional version and its own files intact.
export async function readEdits(restore: (edit: Edit) => void, read: DeviceReader) {
  const saved = await savedEdits();
  let failed = false;
  for (const { id, key, revision, sealed, kind } of saved.sort((a, b) => b.at - a.at)) {
    const release = await lock(key);
    if (!release) continue;
    try {
      if (kind === "note") {
        if (await writeEdit(key, revision, () => {})) await restoreNote(id, key, revision, sealed, release, read);
        else release();
        continue;
      }
      if (kind === "answer") {
        if (await writeEdit(key, revision, () => {})) await restoreAnswer(id, key, sealed, release, read);
        else release();
        continue;
      }
      const edit: Edit = JSON.parse(await read(context(key), sealed));
      if (edit.id !== id) throw new Error("invalid draft");
      if (!await writeEdit(key, revision, () => {})) {
        release();
        continue;
      }
      const slot = { key, revision, edit, stored: edit, incomplete: new Set<string>(), staged: new Map(), release: Promise.resolve(release) };
      if (current.has(id)) setCopies((before) => [...before, slot]);
      else {
        current.set(id, slot);
        restore(edit);
      }
    } catch {
      release();
      failed = true;
    }
  }
  if (failed) throw new Error("unreadable drafts");
}

function take(slot: Slot) {
  setCopies((before) => before.filter((other) => other !== slot));
}

export function selectCopy(key: string) {
  const slot = copies().find((one) => one.key === key);
  if (!slot || current.has(slot.edit.id)) return;
  take(slot);
  current.set(slot.edit.id, slot);
  return slot.edit;
}

export async function discardCopy(key: string) {
  const slot = copies().find((one) => one.key === key);
  if (!slot) return;
  take(slot);
  await erase(slot);
}

const fileKeys = (key: string) => IDBKeyRange.bound([key], [key, []]);
let files = Promise.resolve();

// File encryption is serialized and stays off the keystroke path. A new
// text revision can commit in the meantime without rewriting any bytes.
function stage(slot: Slot, marker: string, address: string, file: File, failure: () => void) {
  if (slot.staged.get(marker) === file && !slot.retry?.has(marker)) return;
  slot.retry?.delete(marker);
  slot.incomplete.add(marker);
  if (file.size > UPLOAD_LIMIT) return failure();
  slot.staged.set(marker, file);
  const { key } = slot;
  const wanted = () => slot.staged.get(marker) === file;
  files = files.then(async () => {
    if (!wanted()) return;
    const bytes = await sealBytes(context(key, marker), await file.arrayBuffer());
    while (wanted()) {
      await slot.saving;
      if (!slot.revision || !wanted()) return;
      const revision = slot.revision;
      if (await writeEdit(key, revision, (store) => {
        if (wanted()) store.put(bytes, [key, address]);
      })) {
        if (wanted()) slot.incomplete.delete(marker);
        return;
      }
      if (slot.revision === revision) throw new Error("draft changed");
    }
  }).catch(() => {
    if (wanted()) {
      (slot.retry ??= new Set()).add(marker);
      failure();
    }
  });
}

async function persist(slot: Slot) {
  const { key } = slot;
  if (!await slot.release) throw new Error("draft in use");
  while (!slot.retired) {
    const { edit, revision } = slot;
    const sealed = await seal(context(key), JSON.stringify(edit));
    if (slot.retired) return;
    const saved = await writeEdit(key, revision, (store) => {
      store.put({ id: edit.id, key, revision: revision + 1, at: Date.now(), sealed }, key);
      if (!edit.waiting.length) return void store.delete(fileKeys(key));
      const keep = new Set(edit.waiting.map((file) => file.address));
      const keys = store.getAllKeys(fileKeys(key));
      keys.onsuccess = () => {
        for (const path of keys.result) if (Array.isArray(path) && !keep.has(String(path[1]))) store.delete(path);
      };
    });
    if (!saved) throw new Error("draft changed");
    slot.revision++;
    slot.stored = edit;
    if (slot.edit === edit) return;
  }
}

function newSlot(edit: Edit): Slot {
  const key = crypto.randomUUID();
  return { key, edit, revision: 0, incomplete: new Set(), staged: new Map(), release: lock(key) };
}

// At most one encryption in flight and one pending revision per draft.
function writeSlot(slot: Slot) {
  slot.saving ??= persist(slot).finally(() => { slot.saving = undefined; });
  return slot.saving;
}

export function saveEdit(edit: Edit, local: Map<string, File>, failure: () => void): Promise<void> {
  const slot = current.get(edit.id) ?? newSlot(edit);
  current.set(edit.id, slot);
  return updateSlot(slot, edit, local, failure);
}

function updateSlot(slot: Slot, edit: Edit, local: Map<string, File>, failure: () => void) {
  const before = new Map(slot.edit.waiting.map((file) => [file.marker, file.address]));
  const waiting = edit.waiting.map((file) => ({
    ...file, address: before.get(file.marker) ?? file.address ?? crypto.randomUUID(),
  }));
  slot.edit = { ...edit, waiting };
  const addresses = new Map(waiting.map((file) => [file.marker, file.address]));
  for (const marker of slot.staged.keys()) if (!addresses.has(marker)) slot.staged.delete(marker);
  for (const marker of slot.incomplete) if (!addresses.has(marker)) slot.incomplete.delete(marker);
  for (const [marker, address] of addresses) {
    const file = local.get(marker);
    if (file) stage(slot, marker, address, file, failure);
  }
  return writeSlot(slot);
}

// A device-only stash can be the last copy of its attachments. Wait for
// both queues and require the exact revision before retiring that copy.
export async function editStored(id: string, origin: string, markers: string[]) {
  const slot = current.get(id);
  if (!slot || slot.edit.origin !== origin) return false;
  await Promise.all([slot.saving, files]);
  // A subsequent edit can remove a marker and clear its pending write
  // before that edit itself reaches disk. Do not trust the old header.
  return current.get(id) === slot && !slot.retired && slot.stored === slot.edit &&
    slot.edit.origin === origin && !slot.incomplete.size &&
    markers.every((marker) => slot.edit.waiting.some((file) => file.marker === marker && file.address));
}

export function editsSaved(): boolean {
  const safe = (slot: Slot) => slot.stored === slot.edit && !slot.incomplete.size;
  return notesSafe() && copies().every(safe) && [...current.values()].every(safe);
}

// The next keystroke gets its own storage slot. Keep the original until
// the outbox commits, even if the user immediately submits another prompt.
export function takeEdit(id: string, local: Map<string, File>, failure: () => void) {
  const slot = current.get(id);
  current.delete(id);
  return async (failed?: Edit, restore = false) => {
    if (!failed) {
      if (slot) await erase(slot);
      return;
    }
    const copy = slot ?? newSlot(failed);
    if (restore) current.set(id, copy);
    else setCopies((before) => [...before, copy]);
    await updateSlot(copy, failed, local, failure);
  };
}

export async function loadUpload(id: string, { marker, name, type, address }: UploadRef) {
  const slot = current.get(id);
  if (!slot) return;
  const local = slot.staged.get(marker);
  if (local) return local;
  const { key } = slot;
  const linked = address ?? slot.edit.waiting.find((file) => file.marker === marker)?.address;
  if (!linked) return;
  const encrypted = await editFile(key, linked);
  if (!encrypted) return;
  const bytes = await openBytes(context(key, marker), encrypted);
  return new File([bytes], name, { type });
}

async function erase(slot: Slot) {
  slot.retired = true;
  slot.staged.clear();
  try {
    await slot.saving?.catch(() => {});
    const { key, revision } = slot;
    if (revision) await writeEdit(key, revision, (store) => {
      store.delete(key);
      store.delete(fileKeys(key));
    });
  } finally {
    await (await slot.release)?.();
  }
}

export async function removeEdit(id: string) {
  const slot = current.get(id);
  if (!slot) return;
  current.delete(id);
  await erase(slot);
}
