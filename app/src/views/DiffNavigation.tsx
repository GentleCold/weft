import { createEffect, createSignal, onCleanup, Show } from "solid-js";

import type { DiffRow } from "../lib/diffContext";
import { touch } from "../lib/device";
import { joinPath } from "../lib/paths";
import { patchWord, symbolAt, symbolGesture, type PatchPosition, type SymbolPosition } from "../lib/symbols";
import type { Reply } from "../proto";
import { query } from "../state/sessions";
import { currentVisit } from "../state/ui";
import { t } from "../strings";
import { IconButton } from "./ui";

export interface DiffSource {
  sessionId: string;
  path: string;
  commit?: string;
  diff: Extract<Reply, { kind: "diff" }>;
  open: (path: string, line: number, commit?: string) => void;
}

type Pick = SymbolPosition & { before: boolean };

function position(row: HTMLElement): PatchPosition | undefined {
  const line = Number(row.dataset.after || row.dataset.before);
  if (line) return { line, before: !row.dataset.after };
}

/** The caret APIs also return the nearest token in the padding after a
 * line. Require the actual glyphs, including on wrapped split rows. */
function hit(event: MouseEvent) {
  const text = (event.target as Element).closest<HTMLElement>(".diff-text");
  const row = text?.closest<HTMLElement>(".diff-line");
  const node = text?.firstChild;
  if (!row || !text || !(node instanceof Text)) return;
  const symbol = symbolAt(event, text);
  const at = position(row);
  if (!symbol || !at || symbol.name.length > 256) return;
  const { name, column } = symbol;
  const range = document.createRange();
  range.setStart(node, column);
  range.setEnd(node, column + name.length);
  for (const box of range.getClientRects()) {
    if (event.clientX >= box.left && event.clientX <= box.right &&
        event.clientY >= box.top && event.clientY <= box.bottom) return { ...at, name, column };
  }
}

/** Resolve in place. Only a unique definition can make a history entry. */
export function diffNavigation(
  source: DiffSource, figure: () => HTMLElement, active: () => boolean, find: (name: string) => void,
  patch: { rows: () => DiffRow[]; split: () => boolean; mount: (index: number) => void; visible: () => DiffRow[] },
) {
  const { sessionId, path, commit, diff } = source;
  const [picked, pick] = createSignal<Pick>();
  const [notice, report] = createSignal("");
  const gesture = symbolGesture();
  const [miss, setMiss] = createSignal("");
  let cursor: Pick | undefined;
  let reveal: Pick | undefined;
  let request: AbortController | undefined;
  const clear = () => {
    request?.abort();
    request = undefined;
    cursor = reveal = undefined;
    setMiss("");
    pick(undefined);
    report("");
  };
  onCleanup(() => request?.abort());
  createEffect(active, (shown) => { if (!shown) clear(); });
  createEffect(() => picked() && [picked()!, patch.visible()] as const, (state) => {
    if (!state) return;
    const [token] = state;
    const side = token.before ? "before" : "after";
    const row = figure().querySelector<HTMLElement>(`.diff-line[data-${side}="${token.line}"]`);
    if (!row) return;
    row.dataset.picked = "";
    const frame = reveal === token && requestAnimationFrame(() => {
      reveal = undefined;
      row.scrollIntoView({ block: "center", inline: "nearest" });
    });
    return () => {
      if (frame) cancelAnimationFrame(frame);
      delete row.dataset.picked;
    };
  });
  const jump = async (token: Pick) => {
    clear();
    // The source position belongs to this immutable patch. Its DOM row
    // may already have scrolled out of the window when the user presses F12.
    if (!active() || !figure().isConnected) return;
    const { before, name, line, column } = token;
    const snapshot = before ? diff.parent : commit;
    const missing = () => { report(t.git.noDefinition); setMiss(name); };
    if (before && !snapshot) return missing();
    if (!snapshot && !diff.revision) return report(t.git.fileChanged);
    const file = snapshot ? path : joinPath(diff.root, path);
    const current = currentVisit();
    const { signal } = request = new AbortController();
    report(t.git.searching);
    try {
      const result = await query(sessionId, {
        kind: "navigate", path: file, commit: snapshot ?? null, name, line, column, references: false,
        revision: snapshot ? undefined : diff.revision!,
      }, "navigation", signal);
      if (signal.aborted) return;
      if (!current() || !active()) return report("");
      const [target] = result.definitions;
      if (result.more || result.definitions.length !== 1 || !target.line) return missing();
      report("");
      source.open(target.path, target.line, snapshot ?? undefined);
    } catch (error) {
      if (signal.aborted) return;
      if (!current() || !active()) return report("");
      if (error instanceof Error && error.message === "git_file_changed") report(t.git.fileChanged);
      else missing();
    }
  };
  const press = (event: PointerEvent) => {
    if (!gesture.press(event)) return;
    const token = hit(event);
    if (!token) return;
    event.preventDefault();
    // Activate this side of a split before capturing the navigation visit.
    figure().focus({ preventScroll: true });
    void jump(token);
  };
  const click = (event: MouseEvent) => {
    if (!gesture.plain(event) || !(event.target as Element).closest(".diff-lines")) return;
    clear();
    cursor = hit(event);
    if (touch || event instanceof PointerEvent && event.pointerType === "touch") pick(cursor);
  };
  const key = (event: KeyboardEvent, previous: string, gutter?: PatchPosition) => {
    const token = picked() ?? cursor;
    if (event.key === "Escape" && (picked() || notice())) clear();
    else if (token && (event.key === "F12" || previous === "g" && event.key === "d")) void jump(token);
    else if (event.key === "w" || event.key === "b") {
      const focused = (event.target as Element).closest<HTMLElement>(".diff-line");
      const from = gutter ?? token ?? (focused ? position(focused) : undefined);
      const next = patchWord(patch.rows(), patch.split(), event.key === "b", from);
      if (!next) return false;
      clear();
      // A focused gutter may be evicted when the next word is far away.
      figure().focus({ preventScroll: true });
      patch.mount(next.index);
      reveal = next.token;
      pick(next.token);
    } else return false;
    return true;
  };
  function Action() {
    return <Show when={picked() || notice()}>
      <span class="diff-definition">
        <Show when={picked()} fallback={<span role="status">{notice()}</span>}>{(token) =>
          <button type="button" class="link" title={t.git.diffKeys}
            aria-keyshortcuts="F12" onClick={() => jump(token())}>
            {t.git.definition} · <code>{token().name}</code>
          </button>}
        </Show>
        <Show when={miss()}>{(name) =>
          <button type="button" class="link" onClick={() => find(name())}>
            {t.git.findInDiff} · <code>{name()}</code>
          </button>
        }</Show>
        <IconButton icon="close" label={t.common.close} onClick={clear} />
      </span>
    </Show>;
  }
  return { press, click, key, clear, Action };
}
