// An unsent form follows navigation. Before recalling an already queued
// public answer, keep an encrypted recovery copy until the question closes.
// A secret lives only in the mounted form, never in a draft.
import { writeEdit } from "../lib/cache";
import { type DeviceReader, seal } from "../lib/credentials";
import type { Question, QueuedReply } from "../proto";
import { profileKey, reserve } from "./pairing";

type Answers = { typed: string[]; picked: string[][] };
type Draft = ({ form: string; answers: Answers; restored?: boolean } | { recalled: string[]; recalling: boolean; opened?: boolean }) & {
  release?: () => void;
};
const secrets = new Map<object, string>();
const bySession = new Map<string, Map<string, Draft>>();

function save(session: string, item: string, draft: Draft) {
  const drafts = bySession.get(session) ?? new Map();
  const previous = drafts.get(item);
  if (draft.release && previous?.release !== draft.release) previous?.release?.();
  else draft.release ??= previous?.release;
  drafts.set(item, draft);
  bySession.set(session, drafts);
}

export function clearAnswers() {
  bySession.clear();
  secrets.clear();
}

export function hasUnfinishedAnswers(session?: string, reload = false): boolean {
  if (session ? [...secrets.values()].includes(session) : secrets.size) return true;
  for (const [id, drafts] of bySession) {
    if (session && session !== id) continue;
    for (const draft of drafts.values()) {
      // Reload keeps the encrypted original. A form edit, a pending
      // recall or a secret is never covered by that copy.
      if ("recalled" in draft) {
        if (!reload || draft.recalling) return true;
      } else if ((!reload || !draft.restored) &&
          (draft.answers.typed.some(Boolean) || draft.answers.picked.some((a) => a.length))) return true;
    }
  }
  return false;
}

const context = (session: string, key: string) => JSON.stringify([profileKey("weft.answer"), session, key]);

function recovery(key: string, unlock: () => Promise<void>) {
  return () => {
    void writeEdit(key, 1, (store) => store.delete(key)).catch(() => {}).finally(unlock);
  };
}

export async function restoreAnswer(session: string, key: string, sealed: string,
  unlock: () => Promise<void>, read: DeviceReader) {
  const reply: QueuedReply = JSON.parse(await read(context(session, key), sealed));
  const release = recovery(key, unlock);
  if (bySession.get(session)?.has(reply.question)) return release();
  save(session, reply.question, { recalled: reply.answers, recalling: false, release });
}

// The daemon permits only non-secret, top-level follow-ups in this queue.
// The form can arrive on the control stream before the recall receipt.
export async function prepareAnswer(session: string, reply: QueuedReply) {
  const key = crypto.randomUUID();
  const unlock = await reserve("weft.edit." + key);
  if (!unlock) throw new Error("draft in use");
  try {
    const sealed = await seal(context(session, key), JSON.stringify(reply));
    if (!await writeEdit(key, 0, (store) => {
      store.put({ kind: "answer", id: session, key, revision: 1, at: Date.now(), sealed }, key);
    })) throw new Error("could not save answer");
  } catch (error) {
    await unlock();
    throw error;
  }
  const draft = { recalled: reply.answers, recalling: true, release: recovery(key, unlock) };
  save(session, reply.question, draft);
  return (saved?: boolean) => {
    draft.recalling = false;
    const drafts = bySession.get(session);
    if (saved === false && drafts?.get(reply.question) === draft) {
      drafts.delete(reply.question);
      draft.release();
    }
  };
}

function prefill(fields: Question[], given?: string[]): Answers {
  const typed = fields.map(() => "");
  const picked: string[][] = fields.map(() => []);
  fields.forEach((field, i) => {
    const value = given?.[i];
    if (!value || field.secret) return;
    if (field.restricted && field.multi) {
      try {
        const options = JSON.parse(value);
        if (Array.isArray(options)) picked[i] = options.filter((o) => field.options.some((choice) => choice.label === o));
      } catch { /* Leave an invalid option unselected. */ }
    } else if (field.options.some((choice) => choice.label === value)) picked[i] = [value];
    else if (!field.restricted) typed[i] = value;
  });
  return { typed, picked };
}

export function answerDraft(session: string, item: string, fields: Question[], editable: boolean) {
  const form = JSON.stringify(fields);
  const saved = editable ? bySession.get(session)?.get(item) : undefined;
  const recalled = saved && "recalled" in saved ? saved.recalled : undefined;
  let current = saved && "form" in saved && saved.form === form ? saved.answers : prefill(fields, recalled);
  if (recalled) save(session, item, { form, answers: current, restored: true });
  const mounted = {};
  return {
    initial: current,
    dispose: () => secrets.delete(mounted),
    update(change: Partial<Answers>) {
      current = { ...current, ...change };
      if (fields.some((q, i) => q.secret && (current.typed[i] || current.picked[i].length))) secrets.set(mounted, session);
      else secrets.delete(mounted);
      const safe = fields.some((q) => q.secret) ? {
        typed: current.typed.map((text, i) => fields[i].secret ? "" : text),
        picked: current.picked.map((values, i) => fields[i].secret ? [] : values),
      } : current;
      save(session, item, { form, answers: safe });
      return current;
    },
  };
}

// Only the current controls or a purge can retire a recovery copy. A
// transcript can still show an answer that a later rewind has reopened.
export function keepAnswers(session: string, pending?: Set<string>, snapshot = false) {
  const drafts = bySession.get(session);
  if (!drafts) return;
  for (const [id, draft] of drafts) {
    if (pending?.has(id)) {
      if ("recalled" in draft) draft.opened = true;
      continue;
    }
    if (pending && "recalled" in draft && !draft.opened && (!snapshot || draft.recalling)) continue;
    drafts.delete(id);
    draft.release?.();
  }
  if (!drafts.size) bySession.delete(session);
}
