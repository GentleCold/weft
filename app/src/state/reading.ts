// A pane outlives its DOM when a drawer or another pane needs the space.
// Keep only positions and explicit choices, never detached nodes or message bodies.
import { createSignal } from "solid-js";
import type { StepPage } from "../lib/steps";
import type { HistoryCursor } from "../proto";

interface ChildAnchor { id: string; offset: number }
export interface Anchor {
  id: string;
  offset: number;
  run?: boolean;
  file?: string;
  fileEnd?: string;
  page?: HistoryCursor;
  passage?: { index: number; offset: number };
}

class Reading {
  anchor?: Anchor;
  /** Oldest explicitly loaded edit when restoring a file in a long turn. */
  edits?: { turn: string; first: number };
  // Never keep the body of a paged message in the navigation history.
  source?: { id: string; seq: number; page: number; top: number };
  sourceEnd = createSignal<{ id: string; seq: number }>();
  steps = new Map<string, StepPage>();
  frozen?: { id: string; first: number };
  private folds = new Map<string, { open: boolean; anchor?: ChildAnchor }>();
  private revision = createSignal(0);

  fold(id: string) {
    this.revision[0]();
    return this.folds.get(id);
  }

  show(id: string, open: boolean, anchor = this.folds.get(id)?.anchor) {
    this.folds.set(id, { open, anchor });
    this.revision[1]((n) => n + 1);
  }
}

const panes = new Map<string, Reading>();

export function reading(id: string) {
  const saved = panes.get(id) ?? new Reading();
  // Retain positions when a thread is replaced, without holding any messages.
  panes.delete(id);
  panes.set(id, saved);
  if (panes.size > 128) panes.delete(panes.keys().next().value!);
  return saved;
}
