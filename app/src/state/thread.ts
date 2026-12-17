// The panel belongs to its thread. Hiding it never cancels a question,
// discards an edit, or inserts anything into the main conversation.
import { createStore } from "solid-js";
import type { Wake } from "../proto";

// Local to this window. Switching tabs or threads never submits a plan
// and never drops a partially written instruction or its retry key.
export interface WakeForm {
  key: string;
  run: string;
  base?: Wake;
  text: string;
  when: number;
  field: string;
  repeat: boolean;
  cron: string;
  zone: string;
  saving?: boolean;
}

export const [wakeForms, changeWakeForms] = createStore<Record<string, WakeForm>>({});

interface Panel {
  tab: "side" | "note" | "wake" | "remote";
  version?: number;
  addition?: { text: string; source?: string };
}

const [panels, change] = createStore<Record<string, Panel>>({});
const [questions, write] = createStore<Record<string, string>>({});
export const panelOf = (id: string) => panels[id];
export const questionOf = (id: string) => questions[id] ?? "";

// A side question and an unsubmitted schedule live in this window only.
export function hasPanelDraft(id?: string): boolean {
  const edited = (form?: WakeForm) => !!(form?.text || form?.base || form?.saving);
  if (id !== undefined) return !!questions[id] || edited(wakeForms[id]);
  return Object.values(questions).some(Boolean) || Object.values(wakeForms).some(edited);
}

function openPanel(id: string, tab: Panel["tab"], version?: number, addition?: Panel["addition"]) {
  change((state) => {
    if (!state[id]) state[id] = { tab, version, addition };
    else Object.assign(state[id], { tab, version, addition });
  });
}

export function openSide(id: string, quote?: string) {
  if (quote) writeQuestion(id, [questionOf(id), quote.trim().replace(/^/gm, "> ") + "\n\n"].filter(Boolean).join("\n"));
  openPanel(id, "side");
}

export function writeQuestion(id: string, text: string) {
  write((state) => { if (text) state[id] = text; else delete state[id]; });
}

export function openNote(id: string, version?: number, addition?: Panel["addition"]) {
  openPanel(id, "note", version, addition);
}

export function openRemote(id: string) {
  openPanel(id, "remote");
}

export function openWakes(id: string) {
  openPanel(id, "wake");
}

export function closeThreadPanel(id: string) {
  change((state) => { delete state[id]; });
}

export function forgetPanel(id: string) {
  closeThreadPanel(id);
  writeQuestion(id, "");
  changeWakeForms((forms) => { delete forms[id]; });
}
