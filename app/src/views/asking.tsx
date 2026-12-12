// What the agent asks the user: a request for leave, or questions. Open,
// either is one card built from the `.ask` parts; answered, a quiet line.

import { createSignal, For, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import type { PermissionOption } from "../proto";
import type { Body } from "../state/sessions";
import { t } from "../strings";
import { Icon } from "./ui";

/** A request for leave. Open, it is a card: what is asked, the command or
 *  the change in question, the answers. Answered, it is one quiet line. */
export function Permission(props: { body: Body<"permission">; onChoose: (optionId: string) => void }): JSX.Element {
  const chosen = () => props.body.options.find((option) => option.id === props.body.chosen);
  // Options are named by what they do. When two do the same, the agent's
  // own names tell them apart.
  const label = (option: PermissionOption) =>
    props.body.options.filter((other) => other.style === option.style).length > 1
      ? option.label
      : t.item.options[option.style];
  return (
    <Show
      when={props.body.chosen === null}
      fallback={
        <div class="permission">
          <strong class="mono">{props.body.title}</strong>
          <span class="muted">{chosen() ? t.item.chosen(label(chosen()!)) : t.item.cancelled}</span>
        </div>
      }
    >
      <div class="ask">
        <div class="ask-head">
          <strong class="ask-text mono">{props.body.title}</strong>
        </div>
        {/* A title that states the command in full needs no second copy of it. */}
        <Show when={props.body.detail && !props.body.title.includes(props.body.detail)}>
          <pre class="code ask-detail">{props.body.detail}</pre>
        </Show>
        <div class="ask-foot">
          <For each={props.body.options}>
            {(option) => (
              <button type="button" class="btn" data-style={option.style} onClick={() => props.onChoose(option.id)}>
                {label(option)}
              </button>
            )}
          </For>
        </div>
      </div>
    </Show>
  );
}

/** Questions from the agent. Each takes one of the offered answers, several
 *  where the agent allows it, or the user's own words. Open, they are one
 *  card: per question a band that asks, then one answer a line. Answered,
 *  they are quiet lines. */
export function Questions(props: { body: Body<"question">; onAnswer: (answers: string[]) => void }): JSX.Element {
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
  const done = () => answers().filter(Boolean).length;
  return (
    <Show
      when={props.body.answers === null}
      fallback={
        <Show when={props.body.answers?.length} fallback={<p class="answers muted">{t.item.skipped}</p>}>
          <div class="answers">
            <For each={props.body.questions}>
              {(question, at) => (
                <p>
                  <span class="muted">{question.header || question.text}</span>
                  <strong>{props.body.answers?.[at()]}</strong>
                </p>
              )}
            </For>
          </div>
        </Show>
      }
    >
      <div class="ask">
        <For each={props.body.questions}>
          {(question, at) => (
            <div class="ask-question" role="group" aria-label={question.text}>
              <div class="ask-head">
                <Show when={question.header}>
                  <span class="chip">{question.header}</span>
                </Show>
                <strong class="ask-text">{question.text}</strong>
                <Show when={question.multi}>
                  <span class="muted">{t.item.multi}</span>
                </Show>
              </div>
              <For each={question.options}>
                {(option) => {
                  const on = () => picked()[at()].includes(option.label) && !(typed()[at()].trim() && !question.multi);
                  return (
                    <button
                      type="button"
                      class={{ "ask-row": true, on: on() }}
                      aria-pressed={on() ? "true" : "false"}
                      onClick={() => {
                        pick(at(), option.label, question.multi);
                        if (!question.multi) setTyped((all) => replace(all, at(), ""));
                      }}
                    >
                      <AskMark multi={question.multi} />
                      <span class="ask-label">
                        <strong>{option.label}</strong>
                        <Show when={option.description}>
                          <span class="muted">{option.description}</span>
                        </Show>
                      </span>
                    </button>
                  );
                }}
              </For>
              <label class={{ "ask-row": true, "ask-own": true, on: !!typed()[at()].trim() }}>
                <Show when={question.options.length > 0}>
                  <AskMark multi={question.multi} />
                </Show>
                <input
                  value={typed()[at()]}
                  placeholder={question.options.length > 0 ? t.item.other : t.item.yourAnswer}
                  aria-label={question.options.length > 0 ? t.item.other : t.item.yourAnswer}
                  onInput={(event) => setTyped((all) => replace(all, at(), event.currentTarget.value))}
                />
              </label>
            </div>
          )}
        </For>
        <div class="ask-foot">
          <button
            type="button"
            class="btn"
            data-style="allow"
            disabled={done() < count}
            onClick={() => props.onAnswer(answers())}
          >
            {t.item.submit}
          </button>
          <button type="button" class="btn" onClick={() => props.onAnswer([])}>
            {t.item.skip}
          </button>
          <Show when={count > 1}>
            <span class="grow" />
            <span class="muted">{t.item.answered(done(), count)}</span>
          </Show>
        </div>
      </div>
    </Show>
  );
}

/** The box in front of an answer: a square that fills for the one answer, a
 *  tick for each of several. */
function AskMark(props: { multi: boolean }): JSX.Element {
  return (
    <span class={{ "ask-mark": true, multi: props.multi }}>
      <Show when={props.multi}>
        <Icon name="check" />
      </Show>
    </span>
  );
}
