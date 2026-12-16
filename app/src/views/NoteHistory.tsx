import { createEffect, createMemo, createSignal, Show } from "solid-js";

import { clockTime } from "../lib/format";
import { createLoad } from "../lib/load";
import type { Note } from "../proto";
import { query } from "../state/sessions";
import { t } from "../strings";
import { Select } from "./pick";
import { BusyDots, IconButton } from "./ui";

export function NoteHistory(props: {
  id: string; latest: number; note?: Note; selected?: number; show: (version?: number) => void; source: (id: string) => void;
}) {
  const [change, compare] = createSignal<number>();
  const version = () => props.selected ?? props.latest;
  const open = () => change() === version();
  const choice = (n: number) => ({
    value: String(n), label: "v" + n, note: n === props.latest ? t.thread.latest : undefined,
  });
  // Keep the menu short even for a note with thousands of edits. Include
  // both ends, neighbouring versions, and direct lookup by version number.
  const options = createMemo(() => {
    const count = Math.min(15, props.latest);
    const start = Math.min(props.latest, Math.max(count, version() + 7));
    const numbers = Array.from({ length: count }, (_, i) => start - i);
    return [...new Set([props.latest, ...numbers, 1])].map(choice);
  });
  const find = (input: string) => {
    const n = Number(input.replace(/^v/i, ""));
    return Number.isInteger(n) && n > 0 && n <= props.latest ? choice(n) : undefined;
  };
  return <section class="thread-history thread-scroll revision">
    <div class="thread-tools">
      <Select small mono value={String(version())} options={options()} label={t.thread.chooseVersion}
        find={props.latest > 15 ? t.thread.findVersion(props.latest) : undefined} custom={find}
        onChange={(value) => {
          compare(undefined);
          props.show(Number(value) === props.latest ? undefined : Number(value));
        }} />
      <Show when={props.note?.revision}>{(row) => <>
        <time title={new Date(row().at).toLocaleString()}>{clockTime(row().at)}</time>
        <div class="thread-spacer" />
        <Show when={row().added}><span class="plus">+{row().added}</span></Show>
        <Show when={row().removed}><span class="minus">−{row().removed}</span></Show>
        <Show when={row().source}>{(item) =>
          <IconButton icon="external" label={t.thread.source} onClick={() => props.source(item())} />}
        </Show>
        <IconButton icon="delta" label={t.thread.changes(version())} on={open()}
          onClick={() => compare(open() ? undefined : version())} />
      </>}</Show>
    </div>
    <Show when={open() && props.note}><Revision id={props.id} version={version()} /></Show>
  </section>;
}

function Revision(props: { id: string; version: number }) {
  const delta = createLoad((_, signal) => query(props.id, { kind: "note_delta", version: props.version }, "note_delta", signal));
  createEffect(() => props.version, delta.reload);
  return <div class="note-delta">
    <header>{t.thread.changes(props.version)}</header>
    <Show when={delta.data()} fallback={<Show when={delta.problem()} fallback={<BusyDots />}>
      <button class="link" onClick={delta.reload}>{t.attach.retry}</button>
    </Show>}>{(edit) =>
      <Show when={edit().removed || edit().inserted} fallback={<p>{t.thread.sharingChange}</p>}>
        <div class="note-delta-body">
          {edit().before}<Show when={edit().removed}>{(old) => <del>{old()}</del>}</Show>
          <Show when={edit().inserted}>{(next) => <ins>{next()}</ins>}</Show>{edit().after}
        </div>
      </Show>}
    </Show>
  </div>;
}
