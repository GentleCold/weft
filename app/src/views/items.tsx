// How each kind of session item looks.

import { createMemo, createSignal, For, Match, Show, Switch } from "solid-js";
import type { JSX } from "@solidjs/web";

import { fileChanges, type FileChange } from "../lib/changes";
import { sourceHtml } from "../lib/source";
import { briefOf, type Run } from "../lib/steps";
import type { Attachment, ItemBody } from "../proto";
import { answer, answerQuestion, type Body, type ViewItem } from "../state/sessions";
import { view } from "../state/ui";
import { clockTime } from "../lib/format";
import { t } from "../strings";
import { Permission, Questions } from "./asking";
import { SentFile, SentFiles } from "./attachments";
import { ChangeList } from "./changes";
import { Delta, Diff } from "./Diff";
import { Markdown } from "./Markdown";
import { copySent } from "../state/attachments";
import { messageCopy } from "../state/outbox";
import { BusyDots, CopyMessage, Icon } from "./ui";

const TOOL_MARK = {
  execute: "terminal", edit: "edit", read: "file", search: "search", fetch: "globe", other: "shuttle",
} as const;

/** One item. `folded` says the item is a step of a run that reads as one
 *  line: `"in"` shows it under that line, `"away"` keeps it out of sight.
 *  `inside` gives what was made inside a call, by a sub-agent. `onRewind`
 *  is there for a message of the user that the session can go back to
 *  before. */
export function ItemView(props: {
  item: ViewItem;
  sessionId: string;
  folded?: "in" | "away";
  inside?: (id: string) => ViewItem[] | undefined;
  onRewind?: () => void;
}): JSX.Element {
  /** The body when it is of `kind`, for a `Match` to narrow on. */
  const as = <K extends ItemBody["kind"]>(kind: K) =>
    props.item.body.kind === kind ? (props.item.body as Body<K>) : undefined;
  return (
    <div
      class={{ item: true, fresh: props.item.fresh, nested: !!props.folded }}
      data-kind={props.item.body.kind}
      data-id={props.item.id}
      hidden={props.folded === "away"}
    >
      <Switch>
        <Match when={as("user")}>
          {(body) => (
            <UserMessage
              text={body().text}
              attachments={body().attachments}
              sessionId={props.sessionId}
              at={props.item.at}
              onRewind={props.onRewind}
            />
          )}
        </Match>
        <Match when={as("agent")}>
          {(body) => <Markdown text={body().text} final={body().done} sessionId={props.sessionId} />}
        </Match>
        <Match when={as("thought")}>{(body) => <Thought body={body()} />}</Match>
        <Match when={as("tool")}>
          {(body) => (
            <Tool sessionId={props.sessionId} body={body()} made={props.inside?.(props.item.id)}>
              {(made) => <ItemView item={made} sessionId={props.sessionId} folded="in" inside={props.inside} />}
            </Tool>
          )}
        </Match>
        <Match when={as("plan")}>{(body) => <Plan body={body()} />}</Match>
        <Match when={as("permission")}>
          {(body) => (
            <Permission body={body()} onChoose={(optionId) => answer(props.sessionId, props.item.id, optionId)} />
          )}
        </Match>
        <Match when={as("question")}>
          {(body) => (
            <Questions body={body()} onAnswer={(answers) => answerQuestion(props.sessionId, props.item.id, answers)} />
          )}
        </Match>
        <Match when={as("compaction") ?? oldCompaction(as("notice"))}>
          {(body) => <Compaction body={body()} />}
        </Match>
        <Match when={as("notice")}>
          {(body) => (
            <Show
              when={body().text !== "forked"}
              fallback={
                // Where a fork left its source: a mark, not a sentence.
                <p class="fork-mark" role="separator" title={t.item.forkPoint} aria-label={t.item.forkPoint}>
                  <Icon name="fork" />
                </p>
              }
            >
              <p class="notice" data-level={body().level}>
                {t.item.notices[body().text] ?? body().text}
              </p>
            </Show>
          )}
        </Match>
      </Switch>
    </div>
  );
}

function oldCompaction(notice?: Body<"notice">): Body<"compaction"> | undefined {
  if (notice?.level !== "info") return;
  const match = /^Context compacted(?:: (\d+) → (\d+) tokens)?$/.exec(notice.text);
  if (!match) return;
  return {
    kind: "compaction", status: "done", automatic: null,
    before: Number(match[1]) || null, after: Number(match[2]) || null,
  };
}

function Compaction(props: { body: Body<"compaction"> }) {
  const labels = t.item.compaction;
  const label = () => {
    const { status, automatic } = props.body;
    if (status !== "done") return labels[status];
    return automatic == null ? labels.done : automatic ? labels.auto : labels.manual;
  };
  const counts = () => {
    const { before, after } = props.body;
    if (before != null && after != null) return labels.change(before.toLocaleString(), after.toLocaleString());
    if (before != null) return labels.before(before.toLocaleString());
    if (after != null) return labels.after(after.toLocaleString());
  };
  return (
    <div class="compact-mark" data-status={props.body.status} role="status">
      <div>
        <span>
          <Show when={props.body.status === "running"} fallback={<Icon name="context" />}><BusyDots /></Show>
          {label()}
        </span>
        <Show when={counts()}>{(text) => <small>{text()}</small>}</Show>
      </div>
    </div>
  );
}

/** What the user said, and beside it when. With `onRewind`, a button beside
 *  it goes back to before it. The time and the button show under the
 *  pointer, or once a finger has tapped the message. */
function UserMessage(props: {
  text: string;
  attachments: Attachment[];
  sessionId: string;
  at: number;
  onRewind?: () => void;
}): JSX.Element {
  const [tapped, setTapped] = createSignal(false);
  // Whether a finger pressed last. The tap counts once its click arrives:
  // what it shows moves the message, and must not come under the same tap.
  let finger = false;
  return (
    <>
      <span class="user-copy"><CopyMessage compact text={() => messageCopy(props)}
        write={() => copySent(props.sessionId, props)} /></span>
      <Show when={props.onRewind}>
        <button
          type="button"
          class={{ "item-act": true, on: tapped() }}
          title={t.chat.rewindHere}
          aria-label={t.chat.rewindHere}
          onClick={() => props.onRewind?.()}
        >
          <Icon name="rewind" />
        </button>
      </Show>
      <Show when={props.at}>
        {(at) => (
          <time class={{ "item-time": true, on: tapped() }} title={t.chat.sentAt(new Date(at()).toLocaleString())}>
            {clockTime(at())}
          </time>
        )}
      </Show>
      <div
        class="user"
        onPointerUp={(event) => (finger = event.pointerType !== "mouse")}
        onClick={() => finger && setTapped((was) => !was)}
      >
        <UserText sessionId={props.sessionId} text={props.text} attachments={props.attachments} />
      </div>
      <UserMark />
    </>
  );
}

function UserText(props: { sessionId: string; text: string; attachments: Attachment[] }): JSX.Element {
  const parts = createMemo(() => {
    const missing = props.attachments.filter((file) => !file.marker || !props.text.includes(file.marker));
    const pieces: (string | Attachment)[] = [];
    let tail = props.text;
    while (tail) {
      let next: Attachment | undefined;
      let at = tail.length;
      for (const file of props.attachments) {
        if (!file.marker) continue;
        const found = tail.indexOf(file.marker);
        if (found >= 0 && found < at) { at = found; next = file; }
      }
      if (at) pieces.push(tail.slice(0, at));
      if (!next) break;
      pieces.push(next);
      tail = tail.slice(at + next.marker!.length);
    }
    return { missing, pieces };
  });
  return <>
    <Show when={parts().missing.length}><SentFiles sessionId={props.sessionId} attachments={parts().missing} /></Show>
    <For each={parts().pieces}>{(part) => typeof part === "string"
      ? <span class="sent-source" innerHTML={sourceHtml(part)} />
      : <SentFile sessionId={props.sessionId} sent={part} />}</For>
  </>;
}

/** Stands for the user beside what they said, as a bot's avatar does for
 *  the bot: a star with four points, on the highlight no bot's tile has. */
function UserMark(): JSX.Element {
  return (
    <svg class="avatar user-mark" viewBox="0 0 48 48" width="28" height="28" aria-hidden="true">
      <path class="avatar-paper" d="M24 4Q28 20 44 24Q28 28 24 44Q20 28 4 24Q20 20 24 4z" />
    </svg>
  );
}

/** The one line a run of steps reads as: what kinds of tools ran, and how
 *  many of them failed. A click shows the steps. */
export function StepsHead(props: { run: Run; open: boolean; onToggle: () => void }): JSX.Element {
  const summary = () => props.run.tools.map(([kind, count]) => `${t.item.tools[kind]} ${count}`).join(" · ");
  return (
    <button
      type="button"
      class={{ "steps-head": true, open: props.open }}
      aria-expanded={props.open ? "true" : "false"}
      onClick={() => props.onToggle()}
    >
      <Icon name="chevron" />
      <span>{summary() || t.item.thought}</span>
      <Show when={props.run.failed > 0}>
        <span class="minus">{t.item.failed(props.run.failed)}</span>
      </Show>
    </button>
  );
}

/** What a finished turn changed, under its last item. One file is one line. */
export function TurnChanges(props: { sessionId: string; changes: FileChange[] }): JSX.Element {
  const added = () => props.changes.reduce((sum, change) => sum + change.added, 0);
  const removed = () => props.changes.reduce((sum, change) => sum + change.removed, 0);
  return (
    <section class="turn-changes">
      <header>
        <span>{t.item.turnChanges(props.changes.length)}</span>
        <Show when={props.changes.length > 1}><Delta added={added()} removed={removed()} /></Show>
      </header>
      <ChangeList sessionId={props.sessionId} changes={props.changes} />
    </section>
  );
}

/** A block that shows one line until it is opened. `mark` stands at the
 *  front of that line in place of the arrow. */
function Fold(props: {
  head: JSX.Element;
  children: JSX.Element;
  class?: string;
  mark?: JSX.Element;
  /** Told as the block opens, with its one line as it stands closed. */
  onOpen?: (head: HTMLElement) => void;
}): JSX.Element {
  const [open, setOpen] = createSignal(false);
  return (
    <div class={[props.class, { fold: true, open: open() }]}>
      <button
        type="button"
        class="fold-head"
        aria-expanded={open() ? "true" : "false"}
        onClick={(event) => {
          if (!open()) props.onOpen?.(event.currentTarget);
          setOpen((was) => !was);
        }}
      >
        <Show when={props.mark} fallback={<Icon name="chevron" />}>
          {props.mark}
        </Show>
        {props.head}
      </button>
      <Show when={open()}>
        <div class="fold-body">{props.children}</div>
      </Show>
    </div>
  );
}

/** A thought. Closed, it reads as its own first line: that says more than
 *  the word "thought" does. */
function Thought(props: { body: Body<"thought"> }): JSX.Element {
  const brief = () => (props.body.done ? props.body.text.trim().split("\n", 1)[0] : "");
  return (
    <Fold
      class="thought"
      head={
        <>
          <span class={{ "thought-label": true, shimmer: !props.body.done }}>
            {props.body.done ? t.item.thought : t.item.thinking}
          </span>
          <Show when={brief()}>
            <span class="thought-brief">{brief()}</span>
          </Show>
        </>
      }
    >
      <p class="thought-text">{props.body.text}</p>
    </Fold>
  );
}

/** A tool call: the colour says what kind. Only a call that still runs or
 *  that failed carries a mark at the end; done is the ordinary case. A call
 *  that started a sub-agent holds what the sub-agent said and did, `made`,
 *  each shown by `children`; while it runs, its line says what the
 *  sub-agent is at. */
function Tool(props: {
  sessionId: string;
  body: Body<"tool">;
  made?: ViewItem[];
  children?: (made: ViewItem) => JSX.Element;
}): JSX.Element {
  const doing = () => {
    const last = props.made?.at(-1);
    return last && props.body.status === "running" ? briefOf(last) : "";
  };
  const changes = createMemo(() => fileChanges(props.body.diffs));
  // A line too long for its row shows in full once the step is open.
  const [clipped, setClipped] = createSignal(false);
  const measure = (head: HTMLElement) => {
    const title = head.querySelector<HTMLElement>(".tool-title");
    setClipped(!!title && title.scrollWidth > title.clientWidth);
  };
  const input = () => {
    const { detail, title } = props.body;
    return detail && detail !== title ? detail : clipped() ? title : "";
  };
  return (
    <>
    <Fold
      class={props.body.agent_path ? "tool subagent" : "tool"}
      onOpen={measure}
      mark={<span class="tool-kind" data-tool={props.body.tool}><Icon name={props.body.agent_path ? "branch" : TOOL_MARK[props.body.tool]} /></span>}
      head={
        <>
          <Show when={props.body.agent_path}><strong>{t.item.subagent}</strong></Show>
          <code class="tool-title">
            {props.body.tool === "edit" && (changes().length || !props.body.title) ? t.item.tools.edit : props.body.title}
          </code>
          <Show when={props.body.agent_path}><small>{t.item.activity[props.body.status]}</small></Show>
          <Show when={doing()}>{(what) => <span class="tool-doing">{what()}</span>}</Show>
          <Show when={props.body.status !== "done"}>
            <span class="tool-status" data-status={props.body.status}>
              <Show when={props.body.status === "failed"} fallback={<BusyDots />}>
                <Icon name="close" />
              </Show>
            </span>
          </Show>
        </>
      }
    >
      <Show when={input()}>{(text) => <pre class="code tool-input">{text()}</pre>}</Show>
      <For each={props.body.diffs}>
        {(diff) => <Diff diff={diff} onOpen={() => view({ kind: "diff", sessionId: props.sessionId, title: diff.path, diffs: [diff] })} />}
      </For>
      <Show when={props.made}>
        <div class="tool-made">
          <For each={props.made}>{(made) => props.children?.(made)}</For>
        </div>
      </Show>
      <Show when={props.body.output && !props.body.agent_path}>
        <pre class="code output">{props.body.output}</pre>
      </Show>
    </Fold>
    <Show when={changes().length && props.body.status !== "failed"}>
      <div class="step-changes"><ChangeList sessionId={props.sessionId} changes={changes()} /></div>
    </Show>
    </>
  );
}

function Plan(props: { body: Body<"plan"> }): JSX.Element {
  return (
    <div class="plan">
      <strong>{t.item.plan}</strong>
      <ol>
        <For each={props.body.steps}>
          {(step) => (
            <li data-status={step.status}>
              <span class="plan-box">
                <Show when={step.status === "done"}>
                  <Icon name="check" />
                </Show>
              </span>
              {step.text}
            </li>
          )}
        </For>
      </ol>
    </div>
  );
}
