import { createSignal } from "solid-js";

import { board, play, resumeBoard, undo, type Board, type Rules } from "../lib/boxes";
import { currentProfile, leavePending, profileKey } from "./pairing";

export function createBoxes() {
  const key = profileKey("weft.boxes");
  let current: Board;
  let selected = false, damaged = false;
  try {
    ({ game: current, selected } = resumeBoard(localStorage.getItem(key)));
  } catch { damaged = true; current = board(); }
  const [game, update] = createSignal(current);
  const [active, select] = createSignal(selected);
  const [failed, setFailed] = createSignal(damaged);
  function save() {
    if (damaged || !currentProfile()) return;
    try {
      if (leavePending()) return;
      const { rules, moves } = current;
      localStorage.setItem(key, JSON.stringify({ rules, moves, selected }));
      setFailed(false);
    } catch { setFailed(true); }
  }
  function change(next: Board) {
    if (current === next) return;
    current = next;
    update(next);
    save();
  }
  return {
    game, active, failed,
    switchTo(boxes: boolean) {
      selected = boxes;
      select(boxes);
      save();
    },
    move(from: Board, id: number) { if (from === current) change(play(current, id)); },
    undo() { change(undo(current)); },
    start(rules: Rules) { change(board(rules)); },
  };
}
