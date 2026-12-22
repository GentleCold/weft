// Choose the target once. A comparison tab pins both revisions while
// other threads keep changing the working tree.
import { createMemo, createSignal, For, Show, untrack } from "solid-js";
import { branchLabel, clockTime } from "../lib/format";
import { revisionLabel } from "../lib/source";
import type { ChangeTotals, Reply, ReviewRange } from "../proto";
import { explorer } from "../state/explorer";
import { query, readTail } from "../state/sessions";
import { related } from "../state/related";
import { confirm, hideViewer, seek, view } from "../state/ui";
import { t } from "../strings";
import { Delta } from "./Diff";
import { Select } from "./pick";
import { BusyDots, Icon } from "./ui";

type Log = Extract<Reply, { kind: "git" }>;
const label = (ref: string) => branchLabel(ref.replace(/^refs\/(heads|remotes)\//, ""));
const trouble = (err: unknown) => t.git.errors[err instanceof Error ? err.message : ""] ?? t.git.changeError;

export function BranchReview(props: { id: string; git: Log; compare: (ref: string) => void }) {
  const id = untrack(() => props.id);
  const store = explorer(id);
  const [choice, setChoice] = createSignal(store.target);
  const [busy, setBusy] = createSignal<boolean>();
  const [problem, report] = createSignal("");
  const branches = createMemo(() => props.git.branches.filter((ref) =>
    ref !== "refs/heads/" + props.git.branch && !ref.endsWith("/HEAD")));
  const target = createMemo(() => {
    const ref = choice();
    return ref && branches().includes(ref) ? ref : props.git.target ?? "";
  });
  const point = () => props.git.review?.target === target() ? props.git.review : undefined;
  const start = async (incremental: boolean) => {
    const ref = target();
    if (!ref || busy() !== undefined) return;
    setBusy(incremental);
    report("");
    try {
      const { range } = await query(id, { kind: "review_branch", target: ref, incremental }, "comparison");
      if (explorer(id) !== store || ref !== target()) return;
      view({ kind: "git", sessionId: id, commit: range.head, range,
        title: (incremental ? t.git.since : t.git.net) + " · " + branchLabel(range.branch) });
    } catch (error) {
      report(trouble(error));
    } finally { setBusy(undefined); }
  };
  return <Show when={target()}>
    <section class="branch-review">
      <Select small label={t.git.target} lead={t.git.target} value={target()} disabled={busy() !== undefined}
        options={branches().map((ref) => ({ value: ref, label: label(ref), icon: "branch" }))}
        find={branches().length > 6 ? t.git.branch : undefined}
        onChange={(ref) => { setChoice(ref); props.compare(ref); report(""); }} />
      <Show when={props.git.branch}>
        <div class="branch-actions">
          <For each={point() ? [true, false] : [false]}>{(incremental) =>
            <button disabled={busy() !== undefined} onClick={() => start(incremental)}>
              <Show when={busy() === incremental} fallback={<Icon name={incremental ? "history" : "branch"} />}><BusyDots /></Show>
              {incremental ? t.git.since : t.git.net}
            </button>}
          </For>
        </div>
        <Show when={point()}>{(last) =>
          <small>{t.git.lastReview} <code>{last().head.slice(0, 8)}</code> · {clockTime(last().at)}</small>}
        </Show>
      </Show>
      <Show when={problem()}><p class="problem" role="alert">{problem()}</p></Show>
    </section>
  </Show>;
}

export function RangeBar(props: {
  id: string; range: ReviewRange; count: number; seen: number; totals?: ChangeTotals; disabled: boolean;
}) {
  const [saving, setSaving] = createSignal(false);
  const [saved, setSaved] = createSignal(false);
  const [problem, report] = createSignal("");
  const [show, setShow] = createSignal(false);
  const range = untrack(() => props.range);
  const done = () => saved() || range.previous?.target === range.target && range.previous.head === range.head;
  const finish = async () => {
    if (done() || saving() || props.disabled) return;
    if (props.count > props.seen && !await confirm(t.git.finishHint(props.count - props.seen), t.git.finish)) return;
    setSaving(true);
    report("");
    try {
      await query(props.id, { kind: "complete_review", range }, "review_saved");
      setSaved(true);
      explorer(props.id).refresh();
    } catch (error) {
      report(trouble(error));
    } finally { setSaving(false); }
  };
  // Comments are ordinary messages. Keep the transcript as their sole
  // durable copy so a rewind or fork also updates this index.
  const earlier = related(props.id, "comments", show);
  const comments = createMemo(() => {
    if (!show()) return [];
    const items = earlier.items().concat(readTail(props.id, (items) => items));
    const found = [];
    const prefix = revisionLabel(range.head, range) + " · ";
    // Guidance can carry a review comment without starting a new turn.
    for (const item of items) {
      if (!item || item.parent || item.body.kind !== "user" || item.body.route?.source ||
          item.body.route?.wake_at || !item.body.text.includes(prefix)) continue;
      const lines = item.body.text.split("\n");
      const at = lines.findIndex((line, i) => !lines[i - 1] && line.includes(prefix) && /^`{3,}$/.test(lines[i + 1]));
      if (at > 0) found.push({ id: item.id, path: lines[at].split(prefix)[0], text: lines[0] });
    }
    return found;
  });
  return <>
    <div class="range-bar">
      <span title={range.base + " → " + range.head}>
        <strong>{range.incremental ? t.git.since : label(range.target)}</strong>
        <code>{range.base.slice(0, 7)} → {range.head.slice(0, 7)}</code>
        <small>{t.git.progress(range.commits, props.seen, props.count)}</small>
        <Show when={props.totals}>{(sum) =>
          <Delta added={sum().added} removed={sum().removed} total />
        }</Show>
      </span>
      <button aria-expanded={show() ? "true" : "false"} onClick={() => setShow(!show())}>{t.git.comments}</button>
      <button disabled={done() || saving() || props.disabled} onClick={finish}>
        <Show when={saving()} fallback={done() ? t.git.finished : t.git.finish}><BusyDots /></Show>
      </button>
    </div>
    <Show when={show()}>
      <div class="review-comments">
        <Show when={earlier.pending()}><BusyDots /></Show>
        <Show when={earlier.failed() || earlier.more()}>
          <button onClick={earlier.retry}>{earlier.failed() ? t.attach.retry : t.chat.moreRecords}</button>
        </Show>
        <Show when={!comments().length && !earlier.pending() && !earlier.failed() && !earlier.more()}>
          <p class="muted">{t.git.noComments}</p>
        </Show>
        <For each={comments()} keyed={(one) => one.id}>{(one) =>
          <button onClick={() => { hideViewer(); seek(props.id, one().id); }}>
            <code>{one().path}</code><span>{one().text}</span>
          </button>}
        </For>
      </div>
    </Show>
    <Show when={problem()}><p class="hint problem" role="alert">{problem()}</p></Show>
  </>;
}
