import { getCM, vim, Vim, type MotionFn } from "@replit/codemirror-vim";
import { EditorSelection, Prec, StateEffect } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

import { inTauri, mac } from "./device";

// Measure the adjacent visual row from its edge. Scanning down at the
// current x can skip a tall image or land on the far side of a wrap.
const displayLine: MotionFn = (cm, head, { forward = false, repeat }, state, input) => {
  if (input.operator) {
    const line = Math.max(0, Math.min(cm.lineCount() - 1, head.line + (forward ? repeat : -repeat)));
    return { line, ch: head.ch };
  }
  const view: EditorView = cm.cm6;
  let at = cm.indexFromPos(head);
  const left = view.contentDOM.getBoundingClientRect().left;
  if (state.lastMotion !== displayLine) state.lastHSPos = (view.coordsAtPos(at)?.left ?? left) - left;
  const x = left + state.lastHSPos;
  for (let i = 0; i < repeat; i++) {
    const origin = EditorSelection.cursor(at, 1);
    const edge = view.moveToLineBoundary(origin, forward, true);
    const across = view.moveByChar(edge, forward);
    if (across.head === edge.head) break;
    const rect = view.coordsAtPos(across.head, forward ? -1 : 1);
    if (!rect) return cm.findPosV(cm.posFromIndex(at), forward ? 1 : -1, "line", state.lastHSPos);
    const y = (rect.top + rect.bottom) / 2;
    let next = view.posAtCoords({ x, y }) ?? across.head;
    // A wrap between adjacent atomic widgets can put the same document
    // offset on two rows. Choose the edge that actually draws on this row.
    const drawn = view.coordsAtPos(next, 1);
    if (drawn && (drawn.bottom < y || drawn.top > y)) {
      next = view.moveByChar(EditorSelection.cursor(next), drawn.bottom < y).head;
    }
    if (forward ? next <= at : next >= at) break;
    at = next;
  }
  const end = cm.posFromIndex(at);
  state.lastHPos = end.ch;
  return end;
};

Vim.defineMotion("displayLine", displayLine);
for (const key of ["j", "k"]) {
  Vim.mapCommand(key, "motion", "displayLine", { forward: key === "j", linewise: true }, { context: "normal" });
}

async function inputSource(view: EditorView, holder: HTMLElement, mode: string) {
  if (!inTauri || !(mac || /Win/i.test(navigator.platform))) return;
  const { invoke } = await import("@tauri-apps/api/core");
  if (!view.hasFocus || holder.dataset.vim !== mode) return;
  await invoke("input_source", { chinese: mode === "insert" });
}

export function enable(view: EditorView, holder: HTMLElement) {
  const keys = EditorView.domEventHandlers({
    blur() { delete holder.dataset.ctrlJ; },
    keydown(event) {
      if (event.key === "Control") return false;
      const prefix = Number(holder.dataset.ctrlJ);
      delete holder.dataset.ctrlJ;
      if (event.isComposing || view.composing || event.keyCode === 229 || event.metaKey || event.altKey ||
          event.shiftKey || holder.dataset.vim !== "insert") return false;
      if (event.ctrlKey && event.code === "KeyJ") {
        holder.dataset.ctrlJ = String(event.timeStamp);
        return true;
      }
      if (prefix && event.timeStamp - prefix < 750 && event.code === "KeyK") {
        const cm = getCM(view);
        if (cm) Vim.handleKey(cm, "<Esc>", "mapping");
        return true;
      }
      return false;
    },
  });
  view.dispatch({ effects: StateEffect.appendConfig.of([Prec.highest(keys), Prec.high(vim())]) });
  const cm = getCM(view);
  if (!cm) return;
  let initialized = false;
  cm.on("vim-mode-change", ({ mode }: { mode: string }) => {
    holder.dataset.vim = mode;
    if (initialized && (mode === "normal" || mode === "insert")) {
      void inputSource(view, holder, mode).catch(() => {});
    }
  });
  Vim.handleKey(cm, "i", "mapping");
  initialized = true;
}
