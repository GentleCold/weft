// One file's changes: old and new line numbers, a mark, the line.

import { createEffect, createMemo, For, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { parseDiff, splitRows, type DiffGap, type DiffLine } from "../lib/diff";
import type { DiffRow } from "../lib/diffContext";
import { patchHits, type PatchHit } from "../lib/find";
import { highlight } from "../lib/highlight";
import { markdownPath } from "../lib/filetypes";
import { createLoad } from "../lib/load";
import type { FileDiff, PatchSource } from "../proto";
import { query } from "../state/sessions";
import { diffWindow, type DiffViewport } from "./diffWindow";
import { findBar, type findState } from "./FindBar";
import { diffContext } from "./DiffContext";
import { diffNavigation, type DiffSource } from "./DiffNavigation";
import { BusyDots, IconButton } from "./ui";
import { t } from "../strings";

const MARKS = { add: "+", del: "−", same: "", hunk: "" } as const;

// Skip headers, gaps and the hidden half of the narrow gutter.
function focusLine(row: Element | null, side: string, step: -1 | 0 | 1 = 0): boolean {
  while (row) {
    const numbers = Array.from(row.querySelectorAll<HTMLButtonElement>("button.diff-no"))
      .filter((button) => button.getClientRects().length);
    const button = numbers.find((one) => one.dataset.side === side) ?? numbers[0];
    if (button) {
      button.focus({ preventScroll: true });
      button.scrollIntoView({ block: "nearest", inline: "nearest" });
      return true;
    }
    if (!step) break;
    row = step > 0 ? row.nextElementSibling : row.previousElementSibling;
  }
  return false;
}

// The figure is the only tab stop for line numbers.
function lineKey(figure: HTMLElement, key: string, target: HTMLElement): boolean {
  if (!key.startsWith("Arrow")) return false;
  if (target !== figure && !target.matches("button.diff-no")) return false;
  const lines = figure.querySelector(".diff-lines");
  if (!lines) return false;
  const vertical = key === "ArrowDown" || key === "ArrowUp";
  const forward = key === "ArrowDown" || key === "ArrowRight";
  const row = target.closest(".diff-lines > *");
  if (!vertical) return focusLine(row, forward ? "after" : "before");
  let next = row && (forward ? row.nextElementSibling : row.previousElementSibling);
  if (!row) {
    // The mounted window includes spare rows above and below the viewport.
    const room = figure.closest(".dock-scroll")!.getBoundingClientRect();
    const top = Math.max(room.top, figure.querySelector("figcaption")!.getBoundingClientRect().bottom);
    next = forward ? lines.firstElementChild : lines.lastElementChild;
    while (next) {
      const box = next.getBoundingClientRect();
      if (box.bottom > top && box.top < room.bottom) break;
      next = forward ? next.nextElementSibling : next.previousElementSibling;
    }
  }
  return focusLine(next, target.dataset.side ?? "after", forward ? 1 : -1) || target !== figure;
}

/** `+3 −1` for a set of diffs. */
export function Delta(props: { added: number; removed: number; total?: boolean }): JSX.Element {
  return (
    <span class="delta" role={props.total ? "img" : undefined}
      aria-label={props.total ? t.git.lineTotals(props.added, props.removed) : undefined}>
      <Show when={props.total || props.added}><b class="plus">+{props.added}</b></Show>
      <Show when={props.total || props.removed}><b class="minus">−{props.removed}</b></Show>
    </span>
  );
}

interface DiffProps {
  find?: ReturnType<typeof findState>;
  viewport?: DiffViewport;
  active?: boolean;
  diff: FileDiff;
  sessionId?: string;
  split?: boolean;
  git?: DiffSource;
  reviewed?: boolean;
  mark?: () => void;
  onOpen?: () => void;
  onLine?: (line: number, before: boolean) => void;
}

/** A collapsed or tracked edit never needs to transfer its patch. */
export function Diff(props: DiffProps): JSX.Element {
  return (
    <Show when={props.diff.source} keyed fallback={<Patch {...props} />}>
      {(source) => <Show when={props.sessionId} fallback={
        <button class="change patch-link" type="button" onClick={props.onOpen}>
          <code>{props.diff.path}</code>
          <Delta added={source.added} removed={source.removed} />
          <span>{t.git.patch}</span>
        </button>
      }>
        {(id) => <Deferred active={props.active !== false} sessionId={id()} path={props.diff.path} source={source} />}
      </Show>}
    </Show>
  );
}

function Deferred(props: { active: boolean; sessionId: string; path: string; source: PatchSource }): JSX.Element {
  const load = createLoad(async (_, signal) => {
    const { id, seq, ord, index: patch } = props.source;
    return query(props.sessionId, { kind: "patch", id, seq, ord, patch }, "patch", signal);
  }, { active: () => props.active });
  return (
    <Show when={load.data()} fallback={
      <Show when={load.problem()} fallback={<BusyDots />}>
        {(error) => <p class="hint" data-no-find>{error()}
          <button type="button" class="link" onClick={load.reload}>{t.attach.retry}</button>
        </p>}
      </Show>
    }>
      {(data) => <Patch active={props.active} diff={{ path: props.path, patch: data().patch }} />}
    </Show>
  );
}

function Patch(props: DiffProps): JSX.Element {
  const patch = createMemo(() => props.diff.patch);
  const parsed = createMemo(() => parseDiff(patch()));
  const git = untrack(() => props.git);
  const active = () => props.active !== false;
  let figure!: HTMLElement;
  const review = git?.diff.patch.startsWith("@@") ? git : undefined;
  let body!: HTMLDivElement;
  const restoreLine = (row: Element, from: HTMLButtonElement | null, step: 1 | -1) => {
    if (!from) return;
    // Follow a focused line or replace a control lost during the render.
    const held = document.activeElement === from && from.dataset.side;
    const lost = document.activeElement === document.body && (!from.isConnected || from.disabled);
    if (!held && !lost) return;
    if (!focusLine(row, from.dataset.side ?? "after", step)) figure.focus({ preventScroll: true });
  };
  const reveal = (gap: DiffGap, up: boolean, count: number) => {
    const at = rows().findIndex((row) => row.gap === gap);
    if (at < start() || at >= start() + visible().length) return;
    const room = figure.closest<HTMLElement>(".dock-scroll");
    const lines = figure.querySelector(".diff-lines");
    const control = lines?.children[at - start()];
    if (!room || !control) return;
    const box = control.getBoundingClientRect();
    const viewport = room.getBoundingClientRect();
    if (box.bottom < viewport.top || box.top > viewport.bottom) return;
    const focused = control.querySelector<HTMLButtonElement>("button:focus");
    // A pending read may finish after the reader moved to another line.
    if (!focused && lines?.contains(document.activeElement)) return;
    const first = at + (up && (rows()[at].hidden ?? 0) > count ? 1 : 0);
    if (first >= start() + visible().length) return locate(first, focused);
    // Keep the new lines in reach when the gap was at the bottom of the viewport.
    requestAnimationFrame(() => {
      const row = lines?.children[first - start()];
      if (!row?.isConnected || !active()) return;
      restoreLine(row, focused, 1);
      const top = row.getBoundingClientRect().top - room.getBoundingClientRect().top;
      if (top > room.clientHeight - 80) room.scrollTop += top - room.clientHeight * .35;
    });
  };
  const context = review && !review.diff.deleted && !review.diff.truncated && !untrack(parsed).truncated
    ? diffContext({ ...review, parent: review.diff.parent, parsed: untrack(parsed), active, reveal })
    : undefined;
  const baseRows = createMemo<DiffRow[]>(() =>
    props.split ? splitRows(parsed().lines) : parsed().lines.map((left) => ({ left })));
  const rows = createMemo<DiffRow[]>(() => context?.rows(baseRows()) ?? baseRows());
  const length = () => rows().length;
  const { start, visible, mount, begin, takeGutter } = diffWindow(rows, active, () => body, props.viewport);
  const find = findBar(() => matches().length, () => navigation?.clear(),
    () => figure.focus({ preventScroll: true }), () => anchor().index, props.find);
  const navigation = review && diffNavigation(review, () => figure, active, find.open, {
    rows, split: () => !!props.split, mount, visible,
  });
  if (navigation) createEffect(() => props.split, navigation.clear);
  const matches = createMemo(() => patchHits(rows(), find.needle()));
  // Paired rows and expanded context reuse their source line objects.
  // Keep the same occurrence when preceding matches are added or reordered.
  type Anchor = { action: number; index: number; line?: DiffLine; start?: number };
  const anchor = createMemo<Anchor>((prior) => {
    const action = find.request();
    const list = matches();
    const source = (hit: PatchHit) => hit.right ? rows()[hit.row].right : rows()[hit.row].left;
    const kept = prior?.action === action && prior.line
      ? list.findIndex((hit) => hit.start === prior.start && source(hit) === prior.line) : -1;
    const index = kept >= 0 ? kept : Math.min(find.index(), Math.max(0, list.length - 1));
    const hit = list[index];
    return { action, index, line: hit && source(hit), start: hit?.start };
  });
  createEffect(anchor, ({ line, index }) => { if (line) find.remember(index); });
  const current = createMemo(() => matches()[find.position()]);
  // Rebuilding ranges after expanding context or restoring a tab must
  // leave the viewport alone. Only a find action moves it.
  let selection: Range | undefined;
  createEffect(() => find.opened() && find.request(), (action) => {
    if (!action || !find.pending()) return;
    const hit = untrack(current);
    if (!hit) return find.consume();
    mount(hit.row);
    let frame: number;
    const scroll = () => {
      const chosen = current();
      if (!chosen || !active() || find.request() !== action) return;
      // Expanding context or changing sides can move the same match
      // between the request and this frame.
      if (chosen.row < start() || chosen.row >= start() + visible().length) {
        mount(chosen.row);
        frame = requestAnimationFrame(scroll);
        return;
      }
      const room = figure.closest<HTMLElement>(".dock-scroll");
      const lines = figure.querySelector<HTMLElement>(".diff-lines");
      if (!room || !lines || !selection) return;
      const box = selection.getBoundingClientRect();
      const head = figure.querySelector("figcaption")!.offsetHeight;
      const outer = room.getBoundingClientRect();
      room.scrollTop += box.top - outer.top - Math.max(head + 4, room.clientHeight * .45);
      const viewport = lines.getBoundingClientRect();
      if (box.left < viewport.left || box.right > viewport.right) {
        lines.scrollLeft += box.left - viewport.left - viewport.width * .4;
      }
      find.consume();
    };
    frame = requestAnimationFrame(scroll);
    return () => cancelAnimationFrame(frame);
  });
  // Highlight with ranges so line selection, quoting and symbol lookup
  // still see one untouched text node per cell.
  createEffect(() => active() && current() && [current(), matches(), start(), visible()] as const, (state) => {
    if (!state) return;
    const [chosen, hits, first, shown] = state;
    const lines = figure.querySelector<HTMLElement>(".diff-lines")!;
    const ranges: Range[] = [];
    let selected: Range | undefined;
    const rangeFor = (hit: PatchHit) => {
      const row = lines.children[hit.row - first];
      const cell = row?.querySelector(hit.right ? ".diff-line:last-child .diff-text" : ".diff-text");
      const node = cell?.firstChild;
      if (!(node instanceof Text) || node.length < hit.end) return;
      const range = document.createRange();
      range.setStart(node, hit.start);
      range.setEnd(node, hit.end);
      return range;
    };
    for (const hit of hits) {
      if (hit.row < first || hit.row >= first + shown.length) continue;
      const range = rangeFor(hit);
      if (hit === chosen) selected = range;
      else if (range) ranges.push(range);
    }
    const clear = highlight(ranges, "weft-match");
    const reset = selected && highlight([selected], "weft-current");
    const fallback = !reset && selected?.startContainer.parentElement;
    if (fallback) fallback.dataset.match = "";
    selection = selected;
    return () => {
      selection = undefined;
      if (fallback) delete fallback.dataset.match;
      clear?.();
      reset?.();
    };
  });
  const gutter = createMemo(() => {
    let largest = 0;
    for (const { left, right } of rows()) {
      largest = Math.max(largest, left?.before ?? 0, (right ?? left)?.after ?? 0);
    }
    return largest >= 1000 ? `calc(${String(largest).length}ch + 12px)` : undefined;
  });
  const hunks = createMemo(() => {
    const starts: number[] = [];
    if (props.onLine) rows().forEach((row, index) => {
      if (row.left?.kind === "hunk") starts.push(index);
    });
    return starts;
  });
  const locate = (at: number, focused = figure.querySelector<HTMLButtonElement>("button:focus")) => {
    navigation?.clear();
    mount(at);
    requestAnimationFrame(() => {
      const room = figure.closest<HTMLElement>(".dock-scroll");
      const row = figure.querySelector(".diff-lines")?.children[at - start()];
      if (!room || !row || !active()) return;
      restoreLine(row, focused, at === length() - 1 ? -1 : 1);
      const head = figure.querySelector("figcaption")!.offsetHeight;
      room.scrollTop += row.getBoundingClientRect().top - room.getBoundingClientRect().top - head - 2;
    });
  };
  const hunk = (next: boolean) => {
    const starts = hunks();
    const wrap = next ? starts[0] : starts[starts.length - 1];
    const rows = figure.querySelector(".diff-lines")?.children;
    // Several hunks can fit without scrolling. Navigate from the focused row.
    const focused = figure.querySelector("button.diff-no:focus")?.closest(".diff-lines > *");
    if (focused && rows) {
      const at = start() + Array.from(rows).indexOf(focused);
      let current = starts.length - 1;
      while (current >= 0 && starts[current] > at) current--;
      return locate(starts[current + (next ? 1 : -1)] ?? wrap);
    }
    const top = figure.querySelector("figcaption")!.getBoundingClientRect().bottom;
    for (const at of next ? starts : [...starts].reverse()) {
      if (next && at < start() || !next && at >= start() + visible().length) continue;
      const row = rows?.[at - start()];
      if (!row || (row.getBoundingClientRect().top - top) * (next ? 1 : -1) > 3) return locate(at);
    }
    locate(wrap);
  };
  let chord = "";
  let until = 0;
  const navigate = (event: KeyboardEvent) => {
    if (!props.onLine || event.defaultPrevented || event.altKey || (event.target as Element).closest("form") ||
        event.metaKey || event.ctrlKey || event.isComposing) return;
    const key = event.key;
    const before = performance.now() < until ? chord : "";
    chord = "";
    const held = takeGutter();
    if (held && event.target === figure && !event.shiftKey && (key.startsWith("Arrow") || key === "Enter")) {
      const index = rows().indexOf(held.row);
      if (index >= 0) {
        event.preventDefault();
        mount(index);
        requestAnimationFrame(() => {
          if (document.activeElement !== figure || !active()) return;
          const row = body.children[index - start()];
          const button = row?.querySelector<HTMLButtonElement>(`button[data-side="${held.side}"]`);
          if (!button) return;
          if (key === "Enter") button.click();
          else if (!lineKey(figure, key, button)) focusLine(row, held.side, 0);
        });
        return;
      }
    }
    if (!event.shiftKey && lineKey(figure, key, event.target as HTMLElement)) {
      navigation?.clear();
      return event.preventDefault();
    }
    const oldSide = held?.side === "before";
    const line = oldSide ? held.row.left?.before : (held?.row.right ?? held?.row.left)?.after;
    if (navigation?.key(event, before, line ? { line, before: oldSide } : undefined)) return event.preventDefault();
    if (key === "c" && (before === "[" || before === "]") && hunks().length) hunk(before === "]");
    else if (key === "[" || key === "]" || key === "g" && before !== "g") {
      chord = key;
      until = performance.now() + 1000;
    } else if (key === "G") locate(length() - (rows().at(-1)?.gap ? 2 : 1));
    else if (key === "g") locate(0);
    else if (key === "j" || key === "k") figure.closest(".dock-scroll")?.scrollBy(0, key === "j" ? 22 : -22);
    else return;
    event.preventDefault();
  };
  const number = (line: number | undefined, before: boolean) => line && props.onLine && (!before || git?.diff.parent)
    ? <button type="button" class="diff-no" tabindex="-1" title={t.git.toSource} data-side={before ? "before" : "after"}
        aria-label={t.git.sourceLine(before ? t.review.before : t.review.after, line)}
        onClick={() => props.onLine?.(line, before)}>{line}</button>
    : <span class="diff-no">{line}</span>;
  const side = (line: DiffLine | undefined, before?: boolean) => (
    <div class="diff-line" data-line={line?.kind ?? "blank"}
      data-before={before !== false ? line?.before : undefined} data-after={!before ? line?.after : undefined}>
      {before !== false && number(line?.before, true)}
      {!before && number(line?.after, false)}
      <span class="diff-mark">{line && MARKS[line.kind]}</span>
      <span class="diff-text">{line?.text ?? " "}</span>
    </div>
  );
  return (
    <figure class="diff" ref={figure} data-path={props.diff.path} tabindex={props.onLine ? 0 : -1}
      aria-label={props.diff.path} onKeyDown={navigate}
      aria-description={props.onLine ? (review ? `${t.git.lineKeys} · ${t.git.diffKeys}` : t.git.lineKeys) : undefined}
      onBlur={() => { takeGutter(); }} onPointerDown={(event) => {
        takeGutter();
        if (body.contains(event.target as Node)) begin(event);
        navigation?.press(event);
      }} onClick={navigation?.click}>
      <figcaption>
        <Show when={props.onOpen} fallback={<span class="diff-path">{props.diff.path}</span>}>
          <button type="button" class="diff-path" title={props.diff.path} onClick={() => props.onOpen?.()}>
            {props.diff.path}
          </button>
        </Show>
        <Delta added={parsed().added} removed={parsed().removed} />
        <Show when={props.mark && !parsed().truncated}>
          <IconButton icon="check" on={props.reviewed} label={props.reviewed ? t.git.viewed : t.git.unviewed} onClick={props.mark!} />
        </Show>
        <Show when={hunks().length > 1}>
          <span class="patch-navigation">
            <IconButton icon="up" label={t.git.previousHunk} onClick={() => hunk(false)} />
            <IconButton icon="down" label={t.git.nextHunk} onClick={() => hunk(true)} />
          </span>
        </Show>
        <div class={{ "code-nav": true, "code-controls": true, finding: find.opened() }}>
          <find.Controls />
        </div>
        {navigation && <navigation.Action />}
      </figcaption>
      <Show when={parsed().truncated}><p class="hint">{t.git.clipped}</p></Show>
      <Show when={context?.invalid}><p class="hint">{t.git.contextUnavailable}</p></Show>
      <div ref={body} class={{ "diff-lines": true, "diff-pairs": !!props.split,
        "diff-wrap": props.split || markdownPath(props.diff.path) }}
        title={review ? t.git.diffKeys : undefined}
        style={{ "--diff-gutter": gutter() }}>
        <For each={visible()} keyed={(row) => row.gap ?? row.left ?? row.right}
          fallback={<p class="diff-empty">{props.diff.patch || "∅"}</p>}>
          {(row) => (
            <Show when={row().gap} keyed fallback={
              <Show when={props.split} fallback={side(row().left)}>
                <div class="diff-pair">{side(row().left, true)}{side(row().right, false)}</div>
              </Show>
            }>
              {(gap) => context && <context.Gap gap={gap} hidden={row().hidden} />}
            </Show>
          )}
        </For>
      </div>
    </figure>
  );
}
