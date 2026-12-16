import { getCM, vim, Vim } from "@replit/codemirror-vim";
import { Prec, StateEffect } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

import { inTauri, mac } from "./device";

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
