// The one list of edited files at the end of the conversation.

import { createMemo, For, onSettled, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import type { FileChange } from "../lib/changes";
import { reading } from "../state/reading";
import { view } from "../state/ui";
import { t } from "../strings";
import { Delta } from "./Diff";
import { FileIcon, PathLabel } from "./fileicon";
import { Icon, IconButton } from "./ui";

const PAGE = 80;
const INLINE = 3;

export function ThreadChanges(props: {
  sessionId: string;
  anchor: string;
  changes: FileChange[];
  disabled: boolean;
  latest: (file: FileChange) => FileChange | undefined;
}): JSX.Element {
  const saved = untrack(() => reading(props.sessionId));
  const key = "thread-changes";
  const choice = createMemo(() => saved.fold(key));
  const open = () => choice()?.open ?? props.changes.length <= INLINE;
  // Restore the file the reader was looking at, even if Git changed the
  // membership of a previous page while the pane was hidden.
  const resume = untrack(() => choice());
  const first = createMemo(() => {
    const file = choice() === resume && saved.anchor && saved.anchor.id === props.anchor && saved.anchor.file;
    const path = file || choice()?.anchor?.id;
    if (!path) return 0;
    const at = props.changes.findIndex((change) => change.path === path);
    return Math.max(0, Math.floor(at / PAGE) * PAGE);
  });
  const end = () => Math.min(first() + PAGE, props.changes.length);
  const go = (index: number) => saved.show(key, true, { id: props.changes[index].path, offset: 0 });
  const review = (file: FileChange, kind: "file" | "diff") => {
    const current = props.latest(file);
    if (!current) return;
    const { path, diffs } = current;
    if (kind === "file") view({ kind, sessionId: props.sessionId, path });
    else view({ kind, sessionId: props.sessionId, title: path, diffs });
  };
  // A split pane can rewrap the replies above the selected file before
  // the pane disappears. Keep the file at its saved viewport offset.
  let section!: HTMLElement;
  onSettled(() => {
    const list = section.closest<HTMLElement>(".chat-list")!;
    let width: number | undefined;
    const observer = new ResizeObserver(([entry]) => {
      const previous = width;
      width = entry.contentRect.width;
      const at = saved.anchor;
      if (previous === undefined || width === previous || !width || !at?.file || at.id !== props.anchor) return;
      const row = section.querySelector<HTMLElement>('[data-change="' + CSS.escape(at.file) + '"]');
      if (row) list.scrollTop += row.getBoundingClientRect().top - list.getBoundingClientRect().top - at.offset;
    });
    observer.observe(section);
    return () => observer.disconnect();
  });
  return (
    <section ref={section} class={{ "thread-changes": true, fold: true, open: open() }} data-summary={props.anchor}>
      <button type="button" class="fold-head" aria-expanded={open() ? "true" : "false"}
        onClick={() => saved.show(key, !open())}>
        <Icon name="chevron" />
        <span>{t.item.threadChanges(props.changes.length)}</span>
      </button>
      <Show when={open()}>
        <Show when={props.changes.length > PAGE}>
          <div class="steps-page">
            <IconButton icon="back" label={t.item.previousFiles} disabled={!first()}
              onClick={() => go(first() - PAGE)} />
            <span class="mono">{first() + 1}–{end()} / {props.changes.length}</span>
            <IconButton icon="forward" label={t.item.nextFiles} disabled={end() === props.changes.length}
              onClick={() => go(end())} />
          </div>
        </Show>
        <ul class="changes">
          <For each={props.changes.slice(first(), end())} keyed={(file) => file.path}>
            {(file) => (
              <li>
                <button type="button" class="change" data-change={file().path} title={t.git.patch}
                  disabled={props.disabled} onClick={() => review(file(), "diff")}>
                  <FileIcon path={file().path} />
                  <PathLabel path={file().path} />
                  <Delta added={file().added} removed={file().removed} />
                </button>
                <IconButton icon="file" label={t.item.openChangedFile(file().path)} disabled={props.disabled}
                  onClick={() => review(file(), "file")} />
              </li>
            )}
          </For>
        </ul>
      </Show>
    </section>
  );
}
