import { createSignal } from "solid-js";

import { board, play, readSelection, resumeBoard, undo, type Board, type Rules } from "../lib/boxes";
import { currentProfile, leavePending, profileKey } from "./pairing";

export function createBoxes(saved?: () => void) {
  const key = profileKey("weft.boxes"), selection = profileKey("weft.game");
  let current: Board, stored: string | null = null;
  let selected = false, invalidSelection = false, damaged = false;
  const [unsaved, setUnsaved] = createSignal(false);
  function load(raw: string | null) {
    const next = resumeBoard(raw);
    stored = raw;
    return next;
  }
  try { selected = readSelection(localStorage.getItem(selection)); }
  catch { invalidSelection = true; }
  try { current = load(localStorage.getItem(key)); }
  catch { damaged = true; current = board(); }
  const [game, update] = createSignal(current);
  const [active, select] = createSignal(selected);
  const [selectionFailed, setSelectionFailed] = createSignal(invalidSelection);
  const [failed, setFailed] = createSignal<"read" | "save" | undefined>(damaged ? "read" : undefined);
  const [conflict, setConflict] = createSignal(false);
  let writing: Promise<void> | undefined;
  function reload() {
    try {
      const raw = localStorage.getItem(key);
      if (!unsaved() && !failed() && raw === stored) return;
      current = load(raw);
      update(current);
      setUnsaved(false);
      setFailed(undefined);
      setConflict(false);
    } catch { setFailed("read"); }
  }

  function change(next: Board) {
    if (current === next) return;
    current = next;
    update(next);
    setUnsaved(true);
    persist(next);
  }
  function persist(next: Board) {
    const save = () => {
      // Only the latest pending move matters. Compare and write under the same profile lock.
      if (next !== current) return;
      if (!currentProfile() || leavePending()) return void setFailed("save");
      const { rules, moves } = next;
      const raw = JSON.stringify({ rules, moves });
      const latest = localStorage.getItem(key);
      if (latest !== stored && latest !== raw) {
        // Only offer to replace the local position if the other save is readable.
        resumeBoard(latest);
        setFailed(undefined);
        setConflict(true);
        return;
      }
      localStorage.setItem(key, raw);
      stored = raw;
      saved?.();
      setUnsaved(false);
      setFailed(undefined);
    };
    try {
      if (navigator.locks) writing = navigator.locks.request(key, save).catch(() => { setFailed("save"); });
      else save();
    } catch { setFailed("save"); }
  }
  return {
    game, active, failed, unsaved, selectionFailed, conflict, reload,
    revision: () => stored,
    settled: () => writing,
    retry() { if (unsaved()) persist(current); },
    switchTo(boxes: boolean) {
      // Switching games must never write stale moves over a newer board from another window.
      if (boxes && !active() && !unsaved()) reload();
      select(boxes);
      try {
        if (!currentProfile() || leavePending()) return void setSelectionFailed(true);
        if (readSelection(localStorage.getItem(selection)) !== boxes) {
          localStorage.setItem(selection, boxes ? "boxes" : "rush");
        }
        setSelectionFailed(false);
      } catch { setSelectionFailed(true); }
    },
    move(from: Board, id: number) { if (from === current) change(play(current, id)); },
    undo() { change(undo(current)); },
    start(rules: Rules) { change(board(rules)); },
  };
}
