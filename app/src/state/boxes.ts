import { createSignal } from "solid-js";

import { board, play, readSelection, resumeBoard, undo, type Board, type Rules } from "../lib/boxes";
import { currentProfile, leavePending, profileKey } from "./pairing";

export function createBoxes() {
  const key = profileKey("weft.boxes"), selection = profileKey("weft.game");
  let current: Board, stored: string | null = null;
  let selected = false, damaged = false;
  function load() {
    const raw = localStorage.getItem(key);
    const next = resumeBoard(raw);
    stored = raw;
    return next;
  }
  try { selected = readSelection(localStorage.getItem(selection)); }
  catch { damaged = true; }
  try { current = load(); }
  catch { damaged = true; current = board(); }
  const [game, update] = createSignal(current);
  const [active, select] = createSignal(selected);
  const [failed, setFailed] = createSignal(damaged);

  function change(next: Board) {
    if (current === next) return;
    current = next;
    update(next);
    try {
      if (!currentProfile() || leavePending()) return;
      if (localStorage.getItem(key) !== stored) {
        setFailed(true);
        return;
      }
      const { rules, moves } = next;
      const raw = JSON.stringify({ rules, moves });
      localStorage.setItem(key, raw);
      stored = raw;
    } catch { setFailed(true); }
  }
  return {
    game, active, failed,
    switchTo(boxes: boolean) {
      // Switching games must never write stale moves over a newer board from another window.
      if (boxes && !active() && !failed()) {
        try { current = load(); update(current); } catch { setFailed(true); }
      }
      select(boxes);
      try {
        if (!currentProfile() || leavePending()) return;
        if (readSelection(localStorage.getItem(selection)) !== boxes) {
          localStorage.setItem(selection, boxes ? "boxes" : "rush");
        }
      } catch { setFailed(true); }
    },
    move(from: Board, id: number) { if (from === current) change(play(current, id)); },
    undo() { change(undo(current)); },
    start(rules: Rules) { change(board(rules)); },
  };
}
