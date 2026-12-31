import { createSignal } from "solid-js";

import { board, play, readSelection, resumeBoard, undo, type Board, type Rules } from "../lib/boxes";
import { currentProfile, leavePending, profileKey } from "./pairing";

export function createBoxes() {
  const key = profileKey("weft.boxes"), selection = profileKey("weft.game");
  let current: Board, stored: string | null = null;
  let selected = false, invalidSelection = false, damaged = false, dirty = false;
  function load() {
    const raw = localStorage.getItem(key);
    const next = resumeBoard(raw);
    stored = raw;
    return next;
  }
  try { selected = readSelection(localStorage.getItem(selection)); }
  catch { invalidSelection = true; }
  try { current = load(); }
  catch { damaged = true; current = board(); }
  const [game, update] = createSignal(current);
  const [active, select] = createSignal(selected);
  const [selectionFailed, setSelectionFailed] = createSignal(invalidSelection);
  const [failed, setFailed] = createSignal(damaged);
  const [conflict, setConflict] = createSignal(false);
  function reload() {
    try {
      current = load();
      update(current);
      dirty = false;
      setFailed(false);
      setConflict(false);
    } catch { setFailed(true); }
  }

  function change(next: Board) {
    if (current === next) return;
    current = next;
    update(next);
    dirty = true;
    const save = () => {
      // Only the latest pending move matters. Compare and write under the same profile lock.
      if (next !== current) return;
      if (!currentProfile() || leavePending()) return void setFailed(true);
      const { rules, moves } = next;
      const raw = JSON.stringify({ rules, moves });
      const latest = localStorage.getItem(key);
      if (latest !== stored && latest !== raw) {
        // Only offer to replace the local position if the other save is readable.
        resumeBoard(latest);
        setFailed(false);
        setConflict(true);
        return;
      }
      localStorage.setItem(key, raw);
      stored = raw;
      dirty = false;
      setFailed(false);
    };
    try {
      if (navigator.locks) void navigator.locks.request(key, save).catch(() => setFailed(true));
      else save();
    } catch { setFailed(true); }
  }
  return {
    game, active, failed, selectionFailed, conflict, reload,
    switchTo(boxes: boolean) {
      // Switching games must never write stale moves over a newer board from another window.
      if (boxes && !active() && !dirty) reload();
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
