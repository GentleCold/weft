import { createSignal } from "solid-js";

import { board, play, readSelection, resumeBoard, serializeBoard, undo, type Board, type Rules } from "../lib/boxes";
import { isPaper, playPaper, resumePaper, serializePaper, undoPaper, type Paper, type PaperSlot } from "../lib/paper";
import type { GameSlot } from "../proto";
import { currentProfile, leavePending, profileKey } from "./pairing";

function position<T>(
  slot: string, resume: (raw: string | null) => T, serialize: (board: T) => string, saved: () => void,
) {
  const key = profileKey("weft." + slot);
  let current: T, stored: string | null = null, damaged = false;
  const [unsaved, setUnsaved] = createSignal(false);
  function load(raw: string | null) {
    const next = resume(raw);
    stored = raw;
    return next;
  }
  try { current = load(localStorage.getItem(key)); }
  catch { damaged = true; current = resume(null); }
  const [game, update] = createSignal<T>(() => current);
  const [failed, setFailed] = createSignal<"read" | "save" | undefined>(damaged ? "read" : undefined);
  const [conflict, setConflict] = createSignal(false);
  let writing: Promise<void> | undefined;
  function reload() {
    try {
      const raw = localStorage.getItem(key);
      if (!unsaved() && !failed() && raw === stored) return;
      current = load(raw);
      update(() => current);
      setUnsaved(false);
      setFailed(undefined);
      setConflict(false);
    } catch { setFailed("read"); }
  }

  function change(next: T) {
    if (current === next) return;
    current = next;
    update(() => next);
    setUnsaved(true);
    persist(next);
  }
  function persist(next: T) {
    const save = () => {
      // Only the latest pending move matters. Compare and write under the same profile lock.
      if (next !== current) return;
      if (!currentProfile() || leavePending()) return void setFailed("save");
      const raw = serialize(next);
      const latest = localStorage.getItem(key);
      if (latest !== stored && latest !== raw) {
        // Only offer to replace the local position if the other save is readable.
        resume(latest);
        setFailed(undefined);
        setConflict(true);
        return;
      }
      localStorage.setItem(key, raw);
      stored = raw;
      saved();
      setUnsaved(false);
      setFailed(undefined);
    };
    try {
      if (navigator.locks) writing = navigator.locks.request(key, save).catch(() => { setFailed("save"); });
      else save();
    } catch { setFailed("save"); }
  }
  return {
    game, current: () => current, failed, unsaved, conflict, reload, change,
    revision: () => stored,
    settled: () => writing,
    retry() { if (unsaved()) persist(current); },
  };
}

export function createBoxes(saved: () => void) {
  const state = position("boxes", resumeBoard, serializeBoard, saved);
  return {
    ...state,
    move(from: Board, id: number) {
      if (from === state.current()) state.change(play(from, id));
    },
    undo() { state.change(undo(state.current())); },
    start(rules: Rules) { state.change(board(rules)); },
  };
}

export function createSheet(slot: PaperSlot, saved: () => void) {
  const state = position(slot, raw => resumePaper(slot, raw), serializePaper, saved);
  return {
    ...state,
    move(from: Paper, path: number[]) {
      const next = from === state.current() && playPaper(from, path);
      if (next) state.change(next);
    },
    undo() { state.change(undoPaper(state.current())); },
  };
}

export function chooseGame() {
  const key = profileKey("weft.game");
  let initial: GameSlot = "rush", invalid = false;
  try {
    const raw = localStorage.getItem(key);
    initial = isPaper(raw) ? raw : readSelection(raw) ? "boxes" : "rush";
  } catch { invalid = true; }
  const [slot, select] = createSignal<GameSlot>(initial);
  const [selectionFailed, fail] = createSignal(invalid);
  function switchTo(next: GameSlot) {
    select(next);
    try {
      if (!currentProfile() || leavePending()) return void fail(true);
      localStorage.setItem(key, next);
      fail(false);
    } catch { fail(true); }
  }
  return { slot, switchTo, selectionFailed };
}
