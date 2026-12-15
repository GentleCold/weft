// One file's changes: old and new line numbers, a mark, the line.

import { createMemo, For, Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import { parseDiff, splitRows, type DiffLine } from "../lib/diff";
import type { FileDiff } from "../proto";
import { t } from "../strings";

const MARKS = { add: "+", del: "−", same: "", hunk: "" } as const;

/** `+3 −1` for a set of diffs. */
export function Delta(props: { added: number; removed: number }): JSX.Element {
  return (
    <span class="delta">
      <b class="plus">+{props.added}</b>
      <b class="minus">−{props.removed}</b>
    </span>
  );
}

export function Diff(props: {
  diff: FileDiff; split?: boolean; onOpen?: () => void; onLine?: (line: number, before: boolean) => void;
}): JSX.Element {
  const parsed = createMemo(() => parseDiff(props.diff.patch));
  const number = (line: number | undefined, before: boolean) => line && props.onLine
    ? <button type="button" class="diff-no" title={t.git.toSource} onClick={() => props.onLine?.(line, before)}>{line}</button>
    : <span class="diff-no">{line}</span>;
  const side = (line: DiffLine | undefined, before: boolean) => (
    <div class="diff-line" data-line={line?.kind ?? "blank"}
      data-before={before ? line?.before : undefined} data-after={before ? undefined : line?.after}>
      {number(before ? line?.before : line?.after, before)}
      <span class="diff-mark">{line && MARKS[line.kind]}</span>
      <span class="diff-text">{line?.text || " "}</span>
    </div>
  );
  return (
    <figure class="diff" data-path={props.diff.path}>
      <figcaption>
        <Show when={props.onOpen} fallback={<span class="diff-path">{props.diff.path}</span>}>
          <button type="button" class="diff-path" onClick={() => props.onOpen?.()}>
            {props.diff.path}
          </button>
        </Show>
        <Delta added={parsed().added} removed={parsed().removed} />
      </figcaption>
      <Show when={props.split && parsed().lines.length} fallback={
      <div class="diff-lines">
        <For each={parsed().lines} fallback={<p class="diff-empty">{props.diff.patch || "∅"}</p>}>
          {(line) => (
            <div class="diff-line" data-line={line.kind} data-before={line.before} data-after={line.after}>
              {number(line.before, true)}
              {number(line.after, false)}
              <span class="diff-mark">{MARKS[line.kind]}</span>
              <span class="diff-text">{line.kind === "hunk" ? line.text || "⋯" : line.text || " "}</span>
            </div>
          )}
        </For>
      </div>
      }>
        <div class="diff-lines diff-pairs">
          <For each={splitRows(parsed().lines)}>{(row) => (
            <div class="diff-pair">{side(row.left, true)}{side(row.right, false)}</div>
          )}</For>
        </div>
      </Show>
    </figure>
  );
}
