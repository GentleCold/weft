// How each kind of session item looks.

import { createMemo, createSignal, For, Match, Show, Switch, untrack } from "solid-js";
import { Portal, type JSX } from "@solidjs/web";

import { planTask } from "../lib/slash";
import { lowerBound } from "../lib/list";
import { sourceHtml } from "../lib/source";
import {
  briefOf, firstStep, needsReply, thoughtTitle, type ChildPage, type Run, STEP_PAGE, type StepPage, type ToolActivity,
} from "../lib/steps";
import type { Attachment, ItemBody, MessageRoute } from "../proto";
import { sessionOf } from "../state/hub";
import { label, linkedThread, mentionable, type Reference, references, visit } from "../state/references";
import { locations } from "../state/runs";
import {
  content, itemPosition, reachable, respond, runningPlan, stopTask, type Body, type ViewItem,
} from "../state/sessions";
import { reading } from "../state/reading";
import { clockTime, spanText } from "../lib/format";
import { t } from "../strings";
import { RemoteCard } from "./Remote";
import { Permission, Questions } from "./asking";
import { SentFile, SentFiles } from "./attachments";
import { Dispatch, PeerLink } from "./Delivery";
import { Markdown } from "./Markdown";
import { PagedMessage } from "./PagedMessage";
import { copySent } from "../state/attachments";
import { messageCopy } from "../state/outbox";
import { BusyDots, CopyMessage, Icon, IconButton, ThreadLoader } from "./ui";

const TOOL_MARK = {
  skill: "extension", execute: "terminal", edit: "edit", read: "file", search: "search", fetch: "globe", other: "shuttle",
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
  inside?: (id: string) => ChildPage<ViewItem> | undefined;
  onRewind?: () => void;
}): JSX.Element {
  const live = () => {
    const view = content.views[props.sessionId];
    return !sessionOf(props.sessionId)?.archived && !!view?.controlsReady && reachable(props.sessionId) && !!view.attention?.some((row) => row.id === props.item.id);
  };
  const remote = () => {
    const body = props.item.body;
    return body.kind === "permission" && body.proposal?.action === "remote" ? body.proposal.record : undefined;
  };
  const sending = () => content.views[props.sessionId]?.submitting.includes(props.item.id) ?? false;
  /** The body when it is of `kind`, for a `Match` to narrow on. */
  const as = <K extends ItemBody["kind"]>(kind: K) =>
    props.item.body.kind === kind ? (props.item.body as Body<K>) : undefined;
  return (
    <div
      class={{ item: true, fresh: props.item.fresh, nested: !!props.folded }}
      data-ord={props.item.ord}
      data-kind={props.item.body.kind}
      data-id={props.item.id}
      hidden={props.folded === "away"}
    >
      <Show when={!props.folded && props.item.parent}>
        {(parent) => <ChildSource sessionId={props.sessionId} parent={parent()} request={needsReply(props.item)} />}
      </Show>
      <Switch>
        <Match keyed when={!!props.item.source_bytes && {
          id: props.item.id, seq: props.item.seq, ord: props.item.ord,
        }}>
          {(version) => <PagedMessage sessionId={props.sessionId} item={props.item} version={version} />}
        </Match>
        <Match when={as("dispatch")}>
          {(body) => <Dispatch sessionId={props.sessionId} id={props.item.id} at={props.item.at} body={body()} />}
        </Match>
        <Match when={as("user")}>
          {(body) => (
            <UserMessage
              id={props.item.id}
              route={body().route}
              replyTo={body().reply_to}
              text={body().text}
              references={body().references}
              attachments={body().attachments}
              sessionId={props.sessionId}
              at={props.item.at}
              onRewind={props.onRewind}
            />
          )}
        </Match>
        <Match when={as("agent")}>
          {(body) => {
            const anchor = untrack(() => reading(props.sessionId).anchor);
            return <Markdown text={body().text} final={body().done} sessionId={props.sessionId}
              passage={anchor && anchor.id === props.item.id ? anchor.passage?.index : undefined}
              base={locations(props.sessionId).base(props.item.ord)} />;
          }}
        </Match>
        <Match when={as("thought")}>{(body) => <Thought sessionId={props.sessionId} id={props.item.id} body={body()} />}</Match>
        <Match when={as("tool")}>
          {(body) => (
            <Tool item={props.item} sessionId={props.sessionId} body={body()} made={props.inside?.(props.item.id)}>
              {(made) => <ItemView item={made} sessionId={props.sessionId} folded="in" inside={props.inside} />}
            </Tool>
          )}
        </Match>
        <Match when={as("plan")}>
          {(body) => <Plan body={body()} running={runningPlan(props.sessionId, props.item)} />}
        </Match>
        <Match when={remote()}>
          {(record) => <RemoteCard session={props.sessionId} record={record()} />}
        </Match>
        <Match when={as("permission")}>
          {(body) => (
            <Permission body={body()} pending={sending() || !live()}
              onChoose={(optionId) => void respond(props.sessionId, props.item.id, optionId)} />
          )}
        </Match>
        <Match when={as("question")}>
          {(body) => (
            <Questions body={body()} pending={sending()} ready={live()} child={!!props.item.parent}
              sessionId={props.sessionId} id={props.item.id}
              queued={content.views[props.sessionId]?.attention?.some((item) => item.id === props.item.id)
                ? undefined : content.views[props.sessionId]?.queue.find((q) => q.reply?.question === props.item.id)?.reply}
              onAnswer={(answers) => void respond(props.sessionId, props.item.id, answers)} />
          )}
        </Match>
        <Match when={as("compaction")}>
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

function ChildSource(props: { sessionId: string; parent: string; request: boolean }) {
  const label = () => {
    if (!props.request) return "";
    const view = content.views[props.sessionId];
    // An attention frame can precede history. Subscribe to history until
    // the parent is present, then observe only that step.
    const at = itemPosition(props.sessionId, props.parent);
    if (at === undefined) {
      void view?.rev;
      return "";
    }
    const body = view?.items[at - view.start]?.body;
    return body?.kind === "tool" ? body.label || body.agent?.path : "";
  };
  return <div class="request-source">
    <Icon name="branch" /><strong>{t.item.subagent}</strong>
    <bdi title={label()}>{label()}</bdi><code title={props.parent}>{props.parent.slice(-8)}</code>
  </div>;
}

function Compaction(props: { body: Body<"compaction"> }) {
  const labels = t.item.compaction;
  const label = () => {
    const { status, automatic } = props.body;
    if (status === "inactive") return labels.inactive;
    if (status !== "done") return status === "failed" ? labels.failed : labels.running;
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
  id: string;
  route?: MessageRoute;
  replyTo?: string;
  text: string;
  references?: string[];
  attachments: Attachment[];
  sessionId: string;
  at: number;
  onRewind?: () => void;
}): JSX.Element {
  // A late answer is a real turn. Use the original form when resident
  // and keep the complete prompt available for copying and older pages.
  const reply = createMemo(() => {
    if (!props.replyTo) return;
    const view = content.views[props.sessionId];
    const at = itemPosition(props.sessionId, props.replyTo);
    if (!view || at === undefined) {
      void view?.rev;
      return;
    }
    const body = view.items[at - view.start]?.body;
    if (body?.kind === "question" && body.answers?.length) return body;
  });
  const task = createMemo(() => props.route?.source || props.route?.wake_at ? undefined : planTask(props.text));
  return (
    <>
      <div class={{ user: true, incoming: !!props.route?.source || !!props.route?.wake_at }}>
        <Show when={props.route?.wake_at}>
          {(at) => <span class="wake-origin"><Icon name="wake" />{t.wake.due(clockTime(at()))}</span>}
        </Show>
        <Show when={props.route?.source}>
          {(peer) => <PeerLink sessionId={props.sessionId} peer={peer()} message={props.id} />}
        </Show>
        <Show when={task() !== undefined}><span class="plan-origin">{t.item.plan}</span></Show>
        <Show when={reply()} fallback={
          <UserText sessionId={props.sessionId} text={task() ?? props.text}
            attachments={props.attachments} links={props.references} />
        }>
          {(form) => <For each={form().questions}>
            {(question, index) => <p class="reply-answer">
              <span class="muted">{question.header || question.text}</span>
              {form().answers?.[index()]}
            </p>}
          </For>}
        </Show>
      </div>
      <Show when={!props.route?.source && !props.route?.wake_at}>
        <span class="sender-mark"><Icon name="shuttle" /></span>
      </Show>
      <div class="user-foot">
        <Show when={!props.route?.wake_at && props.route}>
          {(route) => <span class="message-route">{route().mode === "steer" ? t.thread.status.steered
            : route().mode === "interrupt" ? t.thread.status.interrupted
            : route().source ? t.thread.status.started : t.thread.mode.queue}</span>}
        </Show>
        <Show when={props.at}>
          {(at) => <time title={t.chat.sentAt(new Date(at()).toLocaleString())}>{clockTime(at())}</time>}
        </Show>
        <CopyMessage compact text={() => messageCopy(props)} write={() => copySent(props.sessionId, props)} />
        <Show when={props.onRewind}>
          <IconButton icon="rewind" label={t.chat.rewindHere} onClick={() => props.onRewind?.()} />
        </Show>
      </div>
    </>
  );
}

function UserText(props: { sessionId: string; text: string; attachments: Attachment[]; links?: string[] }): JSX.Element {
  const parts = createMemo(() => {
    const missing = props.attachments.filter((file) => !file.marker || !props.text.includes(file.marker));
    const files = props.attachments.filter((file) => file.marker);
    const links = new Set(props.links);
    const refs = links.size || props.text.includes("@{machine:")
      ? references(props.text).filter((ref) => "machine" in ref || links.has(ref.thread)) : [];
    const inline: (Reference | Attachment)[] = [];
    const slots: number[] = [];
    let source = "";
    let from = 0;
    let index = 0;
    // Parse the full message so a button inside a list, quote or emphasis
    // stays on the same line and keeps the surrounding Markdown layout.
    while (from < props.text.length) {
      while (index < refs.length && refs[index].at < from) index++;
      let next: Reference | Attachment | undefined = refs[index];
      let at = refs[index]?.at ?? props.text.length;
      for (const file of files) {
        const found = props.text.indexOf(file.marker!, from);
        if (found >= 0 && found < at) { at = found; next = file; }
      }
      source += props.text.slice(from, at);
      if (!next) break;
      slots.push(source.length);
      inline.push(next);
      source += "\ufffc";
      from = at + next.marker!.length;
    }
    const root = document.createElement("span");
    root.className = "sent-source";
    if (source) root.innerHTML = sourceHtml(source, slots);
    const targets = slots.length ? Array.from(root.querySelectorAll<HTMLElement>("[data-inline]")) : [];
    return { missing, root, targets, inline };
  });
  return <>
    <Show when={parts().missing.length}><SentFiles sessionId={props.sessionId} attachments={parts().missing} /></Show>
    {parts().root}
    <For each={parts().targets}>{(target, index) => {
      const part = parts().inline[index()];
      return <Portal mount={target}>
        {"thread" in part
          ? <button class={{ "sent-reference": true, archived: !mentionable(props.sessionId, part.thread) }}
              disabled={!linkedThread(props.sessionId, part.thread)}
              title={linkedThread(props.sessionId, part.thread)?.archived ? t.side.readOnly : part.marker}
              onClick={() => visit(props.sessionId, part)}>{label(props.sessionId, part)}</button>
          : "machine" in part
          ? <span class="sent-reference" title={part.marker}>
              <Icon name="machine" />{label(props.sessionId, part)}
            </span>
          : <SentFile sessionId={props.sessionId} sent={part} />}
      </Portal>;
    }}</For>
  </>;
}

// Limit the width even when a turn contains hundreds of commands.
const layers = [1, 2, 3, 4];

export function ToolStack(props: { activity: ToolActivity }) {
  // A label update should not replay the entrance animation.
  const face = createMemo(() => props.activity.call, {
    equals: (a, b) => a?.id === b?.id && a?.tool === b?.tool,
  });
  const label = () => props.activity.call?.label;
  return <>
    <span class="tool-stack" aria-hidden="true">
      <For each={layers.filter((layer) => layer < props.activity.count)}>{() => <i />}</For>
      <Show keyed when={face()} fallback={<span class="tool-face"><ThreadLoader /></span>}>
        {(tool) => <span class="tool-face"><Icon name={TOOL_MARK[tool.tool]} /></span>}
      </Show>
    </span>
    <span class="tool-action" title={label() || undefined}>
      {props.activity.call ? t.item.working[props.activity.call.tool] : t.chat.running}
      <Show when={props.activity.count > layers.length + 1}>
        <span class="tool-count">{t.item.callCount(props.activity.count)}</span>
      </Show>
      {label() && " · " + label()}
    </span>
  </>;
}

const toolSummary = (tools: Run["tools"]) =>
  tools.map(([kind, count]) => `${t.item.tools[kind]} ${count}`).join(" · ");

function ToolSummary(props: { tools: Run["tools"]; id?: string }) {
  return <div class="steps-head summary" data-run={props.id}>
    <Icon name="terminal" />{toolSummary(props.tools)}
  </div>;
}

/** Count every call. Only open the summary if there are details to inspect. */
export function StepsHead(props: { run: Run; first: number; onPage: (page: StepPage) => void }): JSX.Element {
  const total = () => props.run.positions.length;
  const open = () => total() > 0 && props.first >= 0;
  return (
    <>
      <Show when={total()} fallback={
        <ToolSummary tools={props.run.tools} id={props.run.id} />
      }>
        <button type="button" class={{ "steps-head": true, open: open() }} data-run={props.run.id}
          aria-expanded={open() ? "true" : "false"} onClick={() => props.onPage(open() ? "closed" : "latest")}>
          <Icon name="chevron" />
          <span>{[props.run.thought && t.item.thought, toolSummary(props.run.tools)].filter(Boolean).join(" · ")
            || t.item.thought}</span>
        </button>
        <StepPager total={total()} first={props.first} onPage={props.onPage} />
      </Show>
    </>
  );
}

function StepPager(props: { total: number; first: number; onPage: (page: StepPage) => void }) {
  const end = () => Math.min(props.first + STEP_PAGE, props.total);
  return (
    <Show when={props.first >= 0 && props.total > STEP_PAGE}>
      <div class="steps-page">
        <IconButton icon="back" label={t.item.earlierSteps} disabled={!props.first}
          onClick={() => props.onPage(Math.max(0, props.first - STEP_PAGE))} />
        <span class="mono">{props.first + 1}–{end()} / {props.total}</span>
        <IconButton icon="forward" label={t.item.laterSteps} disabled={end() >= props.total}
          onClick={() => props.onPage(end() + STEP_PAGE < props.total ? end() : "latest")} />
        <Show when={end() < props.total}>
          <button class="link" type="button" onClick={() => props.onPage("latest")}>{t.item.newestSteps}</button>
        </Show>
      </div>
    </Show>
  );
}

/** A block that shows one line until it is opened. `mark` stands at the
 *  front of that line in place of the arrow. */
function Fold(props: {
  sessionId: string;
  id: string;
  head: JSX.Element;
  children: JSX.Element;
  class?: string;
  mark?: JSX.Element;
  flat?: boolean;
  /** Told as the block opens, with its one line as it stands closed. */
  onOpen?: (head: HTMLElement) => void;
}): JSX.Element {
  const saved = untrack(() => reading(props.sessionId));
  const open = () => !props.flat && !!saved.fold(props.id)?.open;
  return (
    <div class={[props.class, { fold: true, open: open() }]}>
      <Show when={!props.flat} fallback={<div class="fold-head">{props.mark}{props.head}</div>}>
      <button
        type="button"
        class="fold-head"
        aria-expanded={open() ? "true" : "false"}
        onClick={(event) => {
          if (!open()) props.onOpen?.(event.currentTarget);
          saved.show(props.id, !open());
        }}
      >
        <Show when={props.mark} fallback={<Icon name="chevron" />}>
          {props.mark}
        </Show>
        {props.head}
      </button>
      </Show>
      <Show when={open()}>
        <div class="fold-body">{props.children}</div>
      </Show>
    </div>
  );
}

/** A thought. Closed, it reads as its own first line: that says more than
 *  the word "thought" does. */
function Thought(props: { sessionId: string; id: string; body: Body<"thought"> }): JSX.Element {
  const brief = createMemo(() => props.body.done ? thoughtTitle(props.body.text) : "");
  return (
    <Fold sessionId={props.sessionId} id={props.id}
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
      <p class="thought-text">{brief() ? props.body.text.replace(/\S[^\r\n]*/, brief) : props.body.text}</p>
    </Fold>
  );
}

/** Mounted only inside an open step, including one that finished while open. */
function ChildSteps(props: { sessionId: string; id: string; items: ChildPage<ViewItem>; render?: (item: ViewItem) => JSX.Element }) {
  // Opening a sub-agent is an explicit request to read these steps.
  // Hold this range while the call continues to produce more.
  const saved = untrack(() => reading(props.sessionId));
  const length = () => props.items.positions.length;
  const anchor = (page: StepPage) => {
    const first = firstStep(length(), page);
    const ord = props.items.positions[first];
    return ord === undefined ? undefined : { id: props.items.item(ord).id, offset: 0 };
  };
  // A card can open with only counts. Anchor the first page with details
  // as soon as one exists, unless the reader has selected another page.
  let initial: ReturnType<typeof anchor>;
  const first = createMemo(() => {
    const at = saved.fold(props.id)?.anchor ?? (initial ??= anchor("latest"));
    const ord = at && props.items.position(at.id);
    const index = at && ord !== undefined ? Math.max(0, lowerBound(props.items.positions, ord) - at.offset) : "latest";
    return firstStep(length(), index);
  });
  const choose = (next: StepPage) => saved.show(props.id, true, anchor(next));
  return <div class="tool-made">
    <Show when={props.items.tools.length}><ToolSummary tools={props.items.tools} /></Show>
    <StepPager total={length()} first={first()} onPage={choose} />
    <For each={props.items.positions.slice(first(), first() + STEP_PAGE).map(props.items.item)}>
      {(item) => props.render?.(item)}
    </For>
  </div>;
}

/** A tool call: the colour says what kind. Only a call that still runs or
 *  that failed carries a mark at the end; done is the ordinary case. A call
 *  that started a sub-agent holds what the sub-agent said and did, `made`,
 *  each shown by `children`; while it runs, its line says what the
 *  sub-agent is at. */
function Tool(props: {
  item: ViewItem;
  sessionId: string;
  body: Body<"tool">;
  made?: ChildPage<ViewItem>;
  children?: (made: ViewItem) => JSX.Element;
}): JSX.Element {
  const running = () => props.body.status === "running" || props.body.status === "background";
  const active = () => running() && props.made?.active;
  const doing = () => {
    if (!running() || active()) return "";
    const page = props.made;
    if (!page) return "";
    const last = page.item(page.last);
    if (last.body.kind === "tool") return last.body.status === "running" ? t.item.tools[last.body.tool] : "";
    return briefOf(last);
  };
  const label = () => props.body.diffs.length && !props.body.agent ? "" : props.body.label;
  // A line too long for its row shows in full once the step is open.
  const [clipped, setClipped] = createSignal(false);
  const measure = (head: HTMLElement) => {
    const title = head.querySelector<HTMLElement>(".tool-title");
    setClipped(!!title && title.scrollWidth > title.clientWidth);
  };
  return (
    <>
    <Fold sessionId={props.sessionId} id={props.item.id}
      class={props.body.agent ? "tool subagent" : "tool"}
      flat={!props.made && !props.body.agent}
      onOpen={measure}
      mark={<span class="tool-kind" data-tool={props.body.tool}><Icon name={props.body.agent ? "branch" : TOOL_MARK[props.body.tool]} /></span>}
      head={
        <>
          <Show when={props.body.agent}><strong>{t.item.subagent}</strong></Show>
          <Show when={props.body.tool === "skill"}><strong>{t.item.tools.skill}</strong></Show>
          <code class="tool-title" title={label()}>{label() || t.item.tools[props.body.tool]}</code>
          <Show when={!active() && props.body.agent}>{(agent) => <small>
            {t.item.activity[props.body.status]}
            <Show when={agent().finished_at && agent().finished_at! > props.item.at}>
              {" · "}{spanText(agent().finished_at! - props.item.at)}
            </Show>
          </small>}</Show>
          <Show when={active()}>{(activity) => (
            <span class="tool-live" role="status">
              <ToolStack activity={activity()} />
            </span>
          )}</Show>
          <Show when={doing()}>{(what) => <span class="tool-doing">{what()}</span>}</Show>
          <Show when={!active() && (running() || !props.body.agent && props.body.status === "failed")}>
            <span class="tool-status" data-status={props.body.status} role="img"
              aria-label={props.body.status === "failed" ? t.item.toolFailed : t.item.activity[props.body.status]}>
              <Show when={props.body.status === "failed"} fallback={<ThreadLoader />}>
                <small>{t.item.toolFailed}</small>
              </Show>
            </span>
          </Show>
        </>
      }
    >
      <Show when={clipped()}><pre class="code tool-input">{label()}</pre></Show>
      <Show when={props.body.agent}>{(agent) => <div class="activity-detail">
        <Show when={agent().description}><p>{agent().description}</p></Show>
        <Show when={agent().path && agent().path !== props.body.label}><code>{agent().path}</code></Show>
        <Show when={agent().model}><span>{agent().model}</span></Show>
        <Show when={agent().operations.length}><code>{agent().operations.join(" · ")}</code></Show>
      </div>}</Show>
      <Show when={props.made}>
        {(made) => <ChildSteps sessionId={props.sessionId} id={props.item.id} items={made()} render={props.children} />}
      </Show>
    </Fold>
    <Show when={props.body.status === "background" && props.body.task}>
      {(task) => <button class="task-stop" type="button" onClick={() => stopTask(props.sessionId, props.item.id, task())}>
        <Icon name="stop" />{t.item.stopTask}
      </button>}
    </Show>
    </>
  );
}

function Plan(props: { body: Body<"plan">; running: boolean }): JSX.Element {
  return (
    <div class="plan" data-running={props.running ? "" : undefined}>
      <strong>{t.item.plan}</strong>
      <ol>
        <For each={props.body.steps}>
          {(step) => (
            <li data-status={step.status}>
              <span data-task={step.status} role="img" aria-label={step.status === "done"
                ? t.common.taskDone : step.status === "active" ? t.chat.running : t.common.taskOpen} />
              <span>{step.text}</span>
            </li>
          )}
        </For>
      </ol>
    </div>
  );
}
