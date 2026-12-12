// How each kind of session item looks.

import { createMemo, createSignal, For, Match, Show, Switch, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import type { FileChange } from "../lib/changes";
import { parseDiff } from "../lib/diff";
import type { Run } from "../lib/steps";
import type { ItemBody, PermissionOption } from "../proto";
import { answer, answerQuestion, type ViewItem } from "../state/sessions";
import { setViewing } from "../state/ui";
import { t } from "../strings";
import { ChangeList } from "./changes";
import { Delta, Diff } from "./Diff";
import { Markdown } from "./Markdown";
import { Icon } from "./ui";

type Body<K extends ItemBody["kind"]> = Extract<ItemBody, { kind: K }>;

/** One item. `folded` says the item is a step of a run that reads as one
 *  line: `"in"` shows it under that line, `"away"` keeps it out of sight. */
export function ItemView(props: { item: ViewItem; sessionId: string; folded?: "in" | "away" }): JSX.Element {
  /** The body when it is of `kind`, for a `Match` to narrow on. */
  const as = <K extends ItemBody["kind"]>(kind: K) =>
    props.item.body.kind === kind ? (props.item.body as Body<K>) : undefined;
  return (
    <div
      class={{ item: true, fresh: props.item.fresh, nested: !!props.folded }}
      data-kind={props.item.body.kind}
      hidden={props.folded === "away"}
    >
      <Switch>
        <Match when={as("user")}>{(body) => <div class="user">{body().text}</div>}</Match>
        <Match when={as("agent")}>
          {(body) => <Markdown text={body().text} final={body().done} sessionId={props.sessionId} />}
        </Match>
        <Match when={as("thought")}>{(body) => <Thought body={body()} />}</Match>
        <Match when={as("tool")}>{(body) => <Tool body={body()} />}</Match>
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
        <Match when={as("notice")}>
          {(body) => (
            <p class="notice" data-level={body().level}>
              {t.item.notices[body().text] ?? body().text}
            </p>
          )}
        </Match>
      </Switch>
    </div>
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
export function TurnChanges(props: { changes: FileChange[] }): JSX.Element {
  const added = () => props.changes.reduce((sum, change) => sum + change.added, 0);
  const removed = () => props.changes.reduce((sum, change) => sum + change.removed, 0);
  return (
    <section class="turn-changes">
      <Show when={props.changes.length > 1}>
        <header>
          <span>{t.item.turnChanges(props.changes.length)}</span>
          <Delta added={added()} removed={removed()} />
        </header>
      </Show>
      <ChangeList changes={props.changes} />
    </section>
  );
}

/** A block that shows one line until it is opened. `mark` stands at the
 *  front of that line in place of the arrow. */
function Fold(props: { head: JSX.Element; children: JSX.Element; class?: string; mark?: JSX.Element }): JSX.Element {
  const [open, setOpen] = createSignal(false);
  return (
    <div class={[props.class, { fold: true, open: open() }]}>
      <button
        type="button"
        class="fold-head"
        aria-expanded={open() ? "true" : "false"}
        onClick={() => setOpen((was) => !was)}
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
 *  that failed carries a mark at the end; done is the ordinary case. */
function Tool(props: { body: Body<"tool"> }): JSX.Element {
  const delta = createMemo(() => {
    const total = { added: 0, removed: 0 };
    for (const diff of props.body.diffs) {
      const { added, removed } = parseDiff(diff.patch);
      total.added += added;
      total.removed += removed;
    }
    return total;
  });
  return (
    <Fold
      class="tool"
      mark={<span class="tool-kind" data-tool={props.body.tool} />}
      head={
        <>
          <code class="tool-title">{props.body.title}</code>
          <Show when={props.body.diffs.length > 0}>
            <Delta added={delta().added} removed={delta().removed} />
          </Show>
          <Show when={props.body.status !== "done"}>
            <span class="tool-status" data-status={props.body.status}>
              <Show when={props.body.status === "failed"}>
                <Icon name="close" />
              </Show>
            </span>
          </Show>
        </>
      }
    >
      <Show when={props.body.detail && props.body.detail !== props.body.title}>
        <pre class="code">{props.body.detail}</pre>
      </Show>
      <For each={props.body.diffs}>
        {(diff) => <Diff diff={diff} onOpen={() => setViewing({ kind: "diff", title: diff.path, diffs: [diff] })} />}
      </For>
      <Show when={props.body.output}>
        <pre class="code output">{props.body.output}</pre>
      </Show>
    </Fold>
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

function Permission(props: { body: Body<"permission">; onChoose: (optionId: string) => void }): JSX.Element {
  const chosen = () => props.body.options.find((option) => option.id === props.body.chosen);
  // Options are named by what they do. When two do the same, the agent's
  // own names tell them apart.
  const label = (option: PermissionOption) =>
    props.body.options.filter((other) => other.style === option.style).length > 1
      ? option.label
      : t.item.options[option.style];
  return (
    <div class={{ permission: true, open: props.body.chosen === null }}>
      <strong>{props.body.title}</strong>
      <Show
        when={props.body.chosen === null}
        fallback={<span class="muted">{chosen() ? t.item.chosen(label(chosen()!)) : t.item.cancelled}</span>}
      >
        <Show when={props.body.detail}>
          <pre class="code">{props.body.detail}</pre>
        </Show>
        <div class="permission-options">
          <For each={props.body.options}>
            {(option) => (
              <button type="button" class="btn" data-style={option.style} onClick={() => props.onChoose(option.id)}>
                {label(option)}
              </button>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}

/** Questions from the agent. Each takes one of the offered answers, several
 *  where the agent allows it, or the user's own words. */
function Questions(props: { body: Body<"question">; onAnswer: (answers: string[]) => void }): JSX.Element {
  const count = untrack(() => props.body.questions.length);
  const [picked, setPicked] = createSignal<string[][]>(Array.from({ length: count }, () => []));
  const [typed, setTyped] = createSignal<string[]>(Array.from({ length: count }, () => ""));
  const replace = <T,>(list: T[], at: number, value: T) => list.map((old, index) => (index === at ? value : old));
  const pick = (at: number, label: string, multi: boolean) =>
    setPicked((all) => {
      const mine = all[at];
      const next = !multi ? [label] : mine.includes(label) ? mine.filter((other) => other !== label) : [...mine, label];
      return replace(all, at, next);
    });
  // The user's own words stand in for a single choice and add to several.
  const answerTo = (at: number) => {
    const own = typed()[at].trim();
    if (!props.body.questions[at].multi) return own || picked()[at][0] || "";
    return [...picked()[at], own].filter(Boolean).join(", ");
  };
  const answers = () => props.body.questions.map((_, at) => answerTo(at));
  return (
    <div class={{ questions: true, open: props.body.answers === null }}>
      <Show
        when={props.body.answers === null}
        fallback={
          <Show when={props.body.answers?.length} fallback={<span class="muted">{t.item.skipped}</span>}>
            <dl class="answers">
              <For each={props.body.questions}>
                {(question, at) => (
                  <>
                    <dt>{question.header || question.text}</dt>
                    <dd>{props.body.answers?.[at()]}</dd>
                  </>
                )}
              </For>
            </dl>
          </Show>
        }
      >
        <For each={props.body.questions}>
          {(question, at) => (
            <fieldset class="question">
              <legend>
                <Show when={question.header}>
                  <span class="chip">{question.header}</span>
                </Show>
                {question.text}
              </legend>
              <div class="choices">
                <For each={question.options}>
                  {(option) => (
                    <button
                      type="button"
                      class={{
                        choice: true,
                        on: picked()[at()].includes(option.label) && !(typed()[at()] && !question.multi),
                      }}
                      onClick={() => {
                        pick(at(), option.label, question.multi);
                        if (!question.multi) setTyped((all) => replace(all, at(), ""));
                      }}
                    >
                      <strong>{option.label}</strong>
                      <Show when={option.description}>
                        <span class="muted">{option.description}</span>
                      </Show>
                    </button>
                  )}
                </For>
              </div>
              <input
                value={typed()[at()]}
                placeholder={question.options.length > 0 ? t.item.other : t.item.yourAnswer}
                onInput={(event) => setTyped((all) => replace(all, at(), event.currentTarget.value))}
              />
            </fieldset>
          )}
        </For>
        <div class="permission-options">
          <button
            type="button"
            class="btn"
            data-style="allow"
            disabled={!answers().every(Boolean)}
            onClick={() => props.onAnswer(answers())}
          >
            {t.item.submit}
          </button>
          <button type="button" class="btn" onClick={() => props.onAnswer([])}>
            {t.item.skip}
          </button>
        </div>
      </Show>
    </div>
  );
}
