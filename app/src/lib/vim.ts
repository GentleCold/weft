import { getCM, vim, Vim } from "@replit/codemirror-vim";
import { Prec, StateEffect } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";

Vim.map("jk", "<Esc>", "insert");

export function enable(view: EditorView, holder: HTMLElement) {
  view.dispatch({ effects: StateEffect.appendConfig.of(Prec.high(vim())) });
  const cm = getCM(view);
  if (!cm) return;
  cm.on("vim-mode-change", ({ mode }: { mode: string }) => { holder.dataset.vim = mode; });
  Vim.handleKey(cm, "i", "mapping");
}
