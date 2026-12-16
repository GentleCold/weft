import { createEffect, createMemo, createSignal, For, onCleanup, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { clockTime } from "../lib/format";
import type { SideNote } from "../proto";
import { sessionOf } from "../state/hub";
import { insertText } from "../state/attachments";
import { askSide, content, dismissSide, query, reachable, stopSide } from "../state/sessions";
import { closeThreadPanel, openNote, questionOf, writeQuestion } from "../state/thread";
import { confirm, seek } from "../state/ui";
import { t } from "../strings";
import { Markdown } from "./Markdown";
import { BusyDots, CopyMessage, Icon, IconButton } from "./ui";

export function sideRunning(side?: SideNote | null) {
  return !!side && side.answer === null && !side.problem;
}

export function SideThread(props: { id: string }): JSX.Element {
  const id = untrack(() => props.id);
  const current = () => content.views[id]?.side;
  const [past, setPast] = createSignal<SideNote[]>([]);
  const [loading, setLoading] = createSignal(false);
  const [failed, setFailed] = createSignal(false);
  const [sending, setSending] = createSignal(false);
  const [notice, setNotice] = createSignal("");
  let list!: HTMLDivElement;
  let live!: HTMLDivElement;
  let field!: HTMLTextAreaElement;
  let request: AbortController | undefined;
  let series: string | undefined;
  onCleanup(() => request?.abort());

  async function earlier(before: number, after = 0) {
    const group = series;
    if (!group || before <= after + 1) return;
    request?.abort();
    const { signal } = request = new AbortController();
    setLoading(true);
    setFailed(false);
    try {
      const { exchanges } = await query(id, { kind: "side_history", series: group, before, after }, "side_history", signal);
      if (signal.aborted) return;
      if (!exchanges.length) { setFailed(true); return; }
      const seen = list.scrollHeight;
      const above = !!past().length && after === 0;
      // A long disconnect may leave a gap. Keep a contiguous tail so the
      // next request for earlier questions fills that gap in order.
      setPast((old) => above ? exchanges.concat(old) :
        exchanges[0].number === after + 1 ? old.concat(exchanges) : exchanges);
      requestAnimationFrame(() => {
        if (signal.aborted) return;
        if (above) list.scrollTop += list.scrollHeight - seen;
        else follow();
      });
    } catch {
      if (!signal.aborted) setFailed(true);
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }

  const follow = () => {
    if (live?.isConnected) list.scrollTop = Math.max(0, live.offsetTop - 8);
  };
  const position = createMemo(() => {
    const item = current();
    return item ? { group: item.series, number: item.number } : undefined;
  });
  createEffect(() => [position(), reachable(id)] as const, ([key, online]) => {
    request?.abort();
    setLoading(false);
    const reset = series !== key?.group;
    if (reset) { setPast([]); setFailed(false); }
    series = key?.group;
    if (!key) return;
    const after = reset ? 0 : untrack(past).at(-1)?.number ?? 0;
    if (online) void untrack(() => earlier(key.number, after));
    requestAnimationFrame(follow);
  });
  const submit = async () => {
    const text = questionOf(id);
    if (!text.trim() || sending() || sideRunning(current())) return;
    setSending(true);
    setNotice("");
    if (!await askSide(id, text.trim())) setNotice(t.thread.sendFailed);
    else if (questionOf(id) === text) writeQuestion(id, "");
    setSending(false);
  };
  const bringBack = (text: string) => {
    const prefix = content.views[id]?.draft ? "\n\n" : "";
    if (!insertText(id, prefix + text + "\n")) setNotice(t.thread.noInput);
    else closeThreadPanel(id);
  };
  const clear = async () => {
    const revision = current()?.revision;
    if (revision && await confirm(t.thread.sideConfirm, t.thread.sideClear)) dismissSide(id, revision);
  };
  const more = () => (past()[0]?.number ?? current()?.number ?? 0) > 1;

  return <>
    <div class="side-thread thread-scroll" ref={list}>
      <Show when={!current()}>
        <div class="thread-empty"><Icon name="side" /><p>{t.thread.sideIntro}</p></div>
      </Show>
      <Show when={more() || failed()}>
        <button class="thread-earlier" disabled={loading()} onClick={() => earlier(past()[0]?.number ?? current()!.number)}>
          {loading() ? <BusyDots /> : failed() ? t.attach.retry : t.thread.earlier}
        </button>
      </Show>
      <For each={past()} keyed={(item) => item.number}>
        {(item) => <Exchange id={id} item={item()} back={bringBack} />}
      </For>
      <div ref={live}>
        <Show when={current()}>{(item) => <Exchange id={id} item={item()} back={bringBack} />}</Show>
      </div>
    </div>
    <Show when={notice()}><div class="thread-notice problem" role="alert">{notice()}</div></Show>
    <Show when={!sessionOf(id)?.archived}>
      <footer class="side-editor">
        <textarea ref={field} value={questionOf(id)} placeholder={current() ? t.thread.follow : t.thread.sideHint}
          aria-label={t.thread.question} rows={2}
          onInput={() => { writeQuestion(id, field.value); setNotice(""); }}
          onKeyDown={(event) => {
            if (!event.isComposing && event.key === "Enter" && event.shiftKey) {
              event.preventDefault();
              void submit();
            }
          }} />
        <div class="thread-tools">
          <Show when={current()}>
            <IconButton icon="trash" label={t.thread.sideClear} disabled={sending() || sideRunning(current())} onClick={clear} />
          </Show>
          <div class="thread-spacer" />
          <Show when={sideRunning(current())} fallback={
            <IconButton icon="send" label={t.thread.sendSide} disabled={sending() || !questionOf(id).trim()} onClick={submit} />
          }>
            <IconButton icon="stop" label={t.thread.stopSide} onClick={() => stopSide(id, current()!.revision)} />
          </Show>
        </div>
      </footer>
    </Show>
  </>;
}

function Exchange(props: { id: string; item: SideNote; back: (text: string) => void }) {
  return <article class="side-exchange">
    <div class="thread-tools">
      <span class="thread-number">#{props.item.number}</span>
      <time>{clockTime(props.item.at)}</time>
      <div class="thread-spacer" />
      <Show when={props.item.source}>{(source) =>
        <button onClick={() => { closeThreadPanel(props.id); seek(props.id, source()); }}>{t.thread.source}</button>}
      </Show>
    </div>
    <p class="side-question">{props.item.question}</p>
    <Show when={props.item.answer !== null} fallback={
      <div class={props.item.problem ? "problem" : "hint"} role="status">
        {props.item.problem === "cancelled" ? t.thread.cancelled :
          props.item.problem || <><BusyDots /> {t.chat.sideAsking}</>}
      </div>
    }>
      <Markdown text={props.item.answer ?? ""} sessionId={props.id} base={props.item.cwd} final />
      <div class="thread-tools">
        <CopyMessage compact text={() => props.item.answer ?? ""} />
        <Show when={!sessionOf(props.id)?.archived}>
          <IconButton icon="note" label={t.thread.add} onClick={() =>
            openNote(props.id, undefined, { text: props.item.answer!, source: props.item.source ?? undefined })} />
          <button onClick={() => props.back(props.item.answer!)}>{t.thread.return}<Icon name="up" /></button>
        </Show>
      </div>
    </Show>
  </article>;
}
