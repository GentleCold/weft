import { createEffect, createMemo, createSignal, onSettled, Show, untrack } from "solid-js";

import { DIFF_LIMIT, diffGaps, type DiffGap, type ParsedDiff } from "../lib/diff";
import { CONTEXT_STEP, contextLines, contextRows, expandGap, type DiffRow, type Expansion } from "../lib/diffContext";
import { createLoad } from "../lib/load";
import { query } from "../state/sessions";
import { t } from "../strings";
import { Icon } from "./ui";

interface Options {
  active: () => boolean;
  sessionId: string;
  path: string;
  parent: string | null;
  parsed: ParsedDiff;
  reveal: (gap: DiffGap, up: boolean, count: number) => void;
}

/** One pinned blob per visible patch. Read it on demand, including when
 * the reader reaches the end and we need to know if any lines follow. */
export function diffContext(options: Options) {
  const { parent, parsed, sessionId, path } = options;
  const gaps = diffGaps(parsed.lines);
  const [needed, request] = createSignal(false);
  const [pending, queue] = createSignal<{ gap: DiffGap; up: boolean }>();
  const [expanded, setExpanded] = createSignal(new Map<DiffGap, Expansion>());
  const budget = createMemo(() => {
    let left = DIFF_LIMIT - parsed.lines.length;
    for (const shown of expanded().values()) left -= shown.top.length + shown.bottom.length;
    return left;
  });
  const active = () => !!parent && needed() && options.active();
  const load = createLoad(async (_, signal) => {
    if (!parent) return null;
    const { text } = await query(sessionId, { kind: "git_blob", commit: parent, path }, "source", signal);
    const source = contextLines(text, parsed.lines);
    if (!source || (gaps?.get(undefined)?.before ?? 1) > source.length + 1) return null;
    return source;
  }, { active });
  const reading = () => active() && load.data() === undefined && !load.problem();
  const expand = (gap: DiffGap, up: boolean) => {
    if (pending() && reading()) return;
    const source = load.data();
    if (!source) {
      queue({ gap, up });
      request(true);
      return;
    }
    const shown = expanded().get(gap);
    const next = expandGap(gap, source, shown, up, budget());
    const count = next.top.length + next.bottom.length - (shown ? shown.top.length + shown.bottom.length : 0);
    if (!count) return;
    options.reveal(gap, up, count);
    setExpanded(new Map(expanded()).set(gap, next));
  };
  createEffect(() => load.data() && pending(), (action) => {
    if (!action) return;
    queue(undefined);
    untrack(() => expand(action.gap, action.up));
  });
  function Gap(props: { gap: DiffGap; hidden?: number }) {
    const gap = untrack(() => props.gap);
    const last = gap.count === undefined;
    const first = !last && gap.before === 1;
    const both = () => !first && !last && (props.hidden ?? 0) > CONTEXT_STEP;
    const blocked = () => !parent || !budget() || load.data() === null;
    const busy = () => pending() && reading() ? "true" : undefined;
    const waiting = () => reading() && (pending()?.gap === gap || last);
    let root!: HTMLDivElement;
    onSettled(() => {
      if (!last || needed() || blocked()) return;
      const observer = new IntersectionObserver(([entry]) => {
        if (entry.isIntersecting) {
          observer.disconnect();
          request(true);
        }
      });
      observer.observe(root);
      return () => observer.disconnect();
    });
    const button = (up: boolean) => (
      <button type="button" aria-disabled={busy()} onClick={() => expand(gap, up)}>
        <Icon name={up ? "up" : "down"} />
        {up ? t.git.expandUp : t.git.expandDown}
      </button>
    );
    return (
      <div class="diff-gap" ref={root} title="" data-gap={first ? "before" : last ? "after" : "between"}
        onMouseDown={(event) => event.preventDefault()}>
        <Show when={!blocked() && !load.problem()} fallback={
          <>
            <span role="status">{budget() ? t.git.contextUnavailable : t.git.contextLimit}</span>
            <Show when={load.problem()}><button type="button" onClick={load.reload}>{t.attach.retry}</button></Show>
          </>
        }>
          <Show when={first || both()}>{button(true)}</Show>
          <Show when={!first && !last && !both()}>
            <button type="button" aria-disabled={busy()} onClick={() => expand(gap, false)}>
              {t.git.expandAll(props.hidden!)}
            </button>
          </Show>
          <Show when={last && props.hidden !== undefined || both()}>{button(false)}</Show>
          <small role="status">{waiting() ? t.chat.loading
            : props.hidden && (first || last || both()) ? t.git.hiddenLines(props.hidden) : ""}</small>
        </Show>
      </div>
    );
  }
  return {
    Gap,
    invalid: !gaps,
    rows: (rows: DiffRow[]) => gaps ? contextRows(rows, gaps, load.data() ?? undefined, expanded()) : rows,
  };
}
