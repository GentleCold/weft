// What the agent asks the user: a request for leave, or questions. Open,
// either is one card built from the `.ask` parts; answered, a quiet line.

import { createMemo, createSignal, For, onCleanup, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { ANSWER_LIMIT, type PermissionOption, type QueuedReply } from "../proto";
import { questionIntro, questionRows } from "../lib/steps";
import { utf8 } from "../lib/bytes";
import { answerDraft } from "../state/answers";
import { query, type Body } from "../state/sessions";
import { openExternal, webAddress } from "../lib/web";
import { t } from "../strings";
import { Icon } from "./ui";
import { WakeTime } from "./Wakes";

/** A request for leave. Open, it is a card: what is asked, the command or
 *  the change in question, the answers. Answered, it is one quiet line. */
export function Permission(props: {
  body: Body<"permission">; pending: boolean; onChoose: (optionId: string) => void;
}): JSX.Element {
  const [review, setReview] = createSignal<string>();
  const chosen = () => props.body.options.find((option) => option.id === props.body.chosen);
  // Scoped decisions and amendments must retain the wording the CLI supplied.
  const plan = () => {
    const proposal = props.body.proposal;
    return proposal?.action === "thread" || proposal?.action === "wake" ? proposal : undefined;
  };
  const wake = () => {
    const request = plan();
    return request?.action === "wake" ? request.when : undefined;
  };
  const fork = () => {
    const request = plan();
    return request?.action === "thread" && request.fork ? request : undefined;
  };
  const title = () => wake() ? t.wake.permission : props.body.title;
  const detail = () => props.body.detail && !title().includes(props.body.detail) ? props.body.detail : "";
  const label = (option: PermissionOption) => {
    if (plan() && option.id === "deny") return t.wake.declined;
    if (wake() && option.id === "allow") return t.wake.allow;
    if (fork() && option.id === "allow") return t.wake.fork;
    return option.label || t.item.options[option.style];
  };
  const options = () => plan() ? props.body.options.filter((o) => o.id === "allow" || o.id === "deny") :
    props.body.options;
  return (
    <Show
      when={props.body.chosen === null && (!plan() || wake() || fork())}
      fallback={
        <div class="permission">
          <strong class="mono">{title()}</strong>
          <Show when={props.body.chosen !== null}>
            <span class="muted">{chosen() ? t.item.chosen(label(chosen()!)) : t.item.cancelled}</span>
          </Show>
        </div>
      }
    >
      <div class="ask">
        <div class="ask-head">
          <strong class="ask-text mono">{title()}</strong>
        </div>
        <Show keyed when={wake()}>
          {(when) => <div class="proposal">
            <WakeTime when={when} />
            <Show when={when.repeat}><span>{t.wake.repeatHint}</span></Show>
            <span>{t.wake.info}</span>
          </div>}
        </Show>
        <Show keyed when={fork()}>
          {(request) => <div class="proposal">
            <strong>{t.wake.fork} · <bdi>{request.project.name}</bdi></strong>
            <span>{t.wake.forkHint}</span>
            <code dir="ltr">{request.directory}</code>
            <span>{request.branch ? t.wake.checkout : t.wake.share}
              <Show when={request.branch}>{(branch) => <code dir="ltr"> · {branch()}</code>}</Show>
            </span>
          </div>}
        </Show>
        <Show when={detail()}>
          <Show when={detail().length > 240 || detail().split("\n", 6).length > 5}
            fallback={<pre class="code ask-detail">{detail()}</pre>}>
            <details class="ask-more">
              <summary>{t.item.details}</summary>
              <pre class="code ask-detail">{detail()}</pre>
            </details>
          </Show>
        </Show>
        <Show when={props.body.options.find((o) => o.id === review())?.grant}>
          {(grant) => <>
            <strong class="ask-scope">{t.item.reviewScope}</strong>
            <pre class="code ask-detail" dir="ltr">{grant()}</pre>
          </>}
        </Show>
        <div class="ask-foot">
          <For each={options()}>
            {(option) => (
              <button type="button" class="btn" disabled={props.pending} data-style={option.style}
                onClick={() => option.grant && review() !== option.id ? setReview(option.id)
                  : props.onChoose(option.id)}>
                {option.grant ? (review() === option.id ? t.item.acceptRules : t.item.reviewRules)
                  : label(option)}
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
export function Questions(props: {
  body: Body<"question">; ready: boolean; pending: boolean; child: boolean; queued?: QueuedReply;
  sessionId: string; id: string;
  onAnswer: (answers: string[]) => void;
}): JSX.Element {
  const given = () => props.body.answers ?? props.queued?.answers;
  const site = () => props.body.questions[0]?.site;
  const draft = untrack(() => answerDraft(props.sessionId, props.id, props.body.questions, !given()));
  onCleanup(draft.dispose);
  const [values, show] = createSignal(draft.initial);
  const rows = createMemo(() => questionRows(props.body.questions));
  const typed = () => values().typed;
  const picked = () => values().picked;
  const replace = <T,>(list: T[], at: number, value: T) => list.map((old, index) => (index === at ? value : old));
  const pick = (at: number, input: number, label: string, multi: boolean, optional: boolean) => {
    const mine = picked()[at];
    const next = (multi || optional) && mine.includes(label)
      ? mine.filter((other) => other !== label) : multi ? [...mine, label] : [label];
    show(draft.update({
      picked: replace(picked(), at, next),
      typed: multi ? typed() : replace(typed(), input, ""),
    }));
  };
  const type = (at: number, input: number, value: string) => show(draft.update({
    typed: replace(typed(), input, value),
    picked: input !== at && value.trim() && !props.body.questions[at].multi ? replace(picked(), at, []) : picked(),
  }));
  // The user's own words stand in for a single choice and add to several.
  const answerTo = (at: number) => {
    const question = props.body.questions[at];
    const own = question.secret ? typed()[at] : typed()[at].trim();
    if (!question.multi) return own || picked()[at][0] || "";
    if (question.restricted) return picked()[at].length || !question.optional ? JSON.stringify(picked()[at]) : "";
    return [...picked()[at], own].filter(Boolean).join(", ");
  };
  const answers = createMemo(() => props.body.questions.map((_, at) => answerTo(at)));
  const tooLong = createMemo(() => answers().map((value) => value.length > ANSWER_LIMIT ||
    value.length * 3 > ANSWER_LIMIT && utf8.encode(value).length > ANSWER_LIMIT));
  const done = () => rows().filter(({ at, input }) => answers()[at] || answers()[input]).length;
  const ready = () => props.body.questions.every((question, at) => !tooLong()[at] && (question.optional || !!answers()[at]));
  return (
    <Show
      when={!given()}
      fallback={
        <Show when={given()?.length} fallback={<p class="answers muted">{t.item.skipped}</p>}>
          <div class="answers">
            <Show when={props.queued && !props.body.answers}><span class="chip">{t.chat.queued}</span></Show>
            <For each={rows()}>
              {({ question, at, input }) => (
                <p>
                  <span class="muted">{question.header || question.text}</span>
                  <strong>{[given()?.[at], input !== at && given()?.[input]].filter(Boolean).join(", ")}</strong>
                </p>
              )}
            </For>
          </div>
        </Show>
      }
    >
      <Show when={site()} fallback={<div class="ask questionnaire">
        <Show when={questionIntro(props.body.prompt, props.body.questions)}>
          {(intro) => <p class="ask-prompt">{intro()}</p>}
        </Show>
        <For each={rows()}>
          {({ question, at, input }) => (
            <div class="ask-question" role="group" aria-label={question.text}>
              <div class="ask-head">
                <Show when={question.header}>
                  <span class="chip">{question.header}</span>
                </Show>
                <strong class="ask-text">{question.text}</strong>
                <Show when={question.optional}><span class="muted">{t.item.optional}</span></Show>
                <Show when={question.multi}>
                  <span class="muted">{t.item.multi}</span>
                </Show>
              </div>
              <For each={question.options}>
                {(option) => {
                  const on = () => picked()[at].includes(option.label) && !(typed()[input].trim() && !question.multi);
                  return (
                    <button
                      type="button"
                      class={{ "ask-row": true, on: on() }}
                      disabled={props.pending}
                      aria-pressed={on() ? "true" : "false"}
                      onClick={() => pick(at, input, option.label, question.multi, question.optional)}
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
              <Show when={!question.restricted || input !== at}>
                <label class={{ "ask-row": true, "ask-own": true, on: !!typed()[input].trim() }}>
                  <Show when={question.options.length > 0}>
                    <AskMark multi={question.multi} />
                  </Show>
                  <input
                    disabled={props.pending || question.secret && !props.ready}
                    type={question.secret ? "password" : "text"}
                    autocomplete={question.secret ? "new-password" : "off"}
                    spellcheck={!question.secret}
                    value={typed()[input]}
                    aria-invalid={tooLong()[input] ? "true" : undefined}
                    placeholder={question.options.length > 0 ? t.item.other : t.item.yourAnswer}
                    aria-label={question.options.length > 0 ? t.item.other : t.item.yourAnswer}
                    onInput={(event) => type(at, input, event.currentTarget.value)}
                  />
                </label>
              </Show>
              <Show when={tooLong()[at] || tooLong()[input]}>
                <p class="problem" role="alert">{t.item.answerTooLong(ANSWER_LIMIT / 1024)}</p>
              </Show>
            </div>
          )}
        </For>
        <Show when={props.body.delivery !== "blocking"}>
          <p class="ask-timing">{props.body.delivery === "follow_up" && !props.child
            ? t.item.followUp : t.item.concurrent}</p>
        </Show>
        <div class="ask-foot">
          <button
            type="button"
            class="btn"
            data-style="allow"
            disabled={props.pending || !props.ready || !ready()}
            onClick={() => props.onAnswer(answers())}
          >
            {props.pending ? t.item.sending : props.ready ? t.item.submit : t.item.awaiting}
          </button>
          <button type="button" class="btn" disabled={props.pending || !props.ready} onClick={() => props.onAnswer([])}>
            {t.item.skip}
          </button>
          <Show when={rows().length > 1}>
            <span class="grow" />
            <span class="muted">{t.item.answered(done(), rows().length)}</span>
          </Show>
        </div>
      </div>}>
        {(origin) => <Authorization site={origin()} sessionId={props.sessionId} id={props.id}
          pending={props.pending || !props.ready} onAnswer={props.onAnswer} />}
      </Show>
    </Show>
  );
}

/** A sign-in URL can carry a short-lived credential. Fetch it only for an
 *  explicit click, and never place it in the DOM, history or cache. */
function Authorization(props: {
  site: string; sessionId: string; id: string; pending: boolean; onAnswer: (answers: string[]) => void;
}): JSX.Element {
  const [loading, setLoading] = createSignal(false);
  const [failed, setFailed] = createSignal(false);
  let closed = false;
  onCleanup(() => { closed = true; });
  const open = async () => {
    const site = props.site;
    setLoading(true);
    setFailed(false);
    try {
      const { url } = await query(props.sessionId, { kind: "authorization", id: props.id }, "authorization");
      if (closed) return;
      if (!webAddress(url) || !url.startsWith("https://") || new URL(url).origin !== site) throw new Error();
      openExternal(url);
    } catch {
      if (!closed) setFailed(true);
    } finally {
      if (!closed) setLoading(false);
    }
  };
  return (
    <div class="ask">
      <div class="ask-head"><Icon name="lock" /><strong class="ask-text">{t.item.authorization}</strong></div>
      <button type="button" class="ask-row" disabled={props.pending || loading()} onClick={() => void open()}>
        <Icon name="globe" /><span class="ask-label">{props.site}<span class="muted">{t.item.openSite}</span></span>
      </button>
      <Show when={failed()}><p class="ask-help problem">{t.item.siteFailed}</p></Show>
      <div class="ask-foot">
        <button type="button" class="btn" data-style="allow" disabled={props.pending || loading()}
          onClick={() => props.onAnswer([props.site])}>{t.item.authorized}</button>
        <button type="button" class="btn" disabled={props.pending} onClick={() => props.onAnswer([])}>
          {t.item.skip}
        </button>
      </div>
    </div>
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
