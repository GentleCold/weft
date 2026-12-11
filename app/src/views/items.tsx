// How each kind of session item looks.

import { createMemo, createSignal, For, Match, Show, Switch } from "solid-js";
import type { JSX } from "@solidjs/web";

import { parseDiff } from "../lib/diff";
import { openLink, renderMarkdown } from "../lib/markdown";
import type { FileDiff, ItemBody, PermissionOption } from "../proto";
import { answer, type ViewItem } from "../state/sessions";
import { t } from "../strings";
import { Icon } from "./ui";

type Body<K extends ItemBody["kind"]> = Extract<ItemBody, { kind: K }>;

export function ItemView(props: { item: ViewItem; sessionId: string }): JSX.Element {
  /** The body when it is of `kind`, for a `Match` to narrow on. */
  const as = <K extends ItemBody["kind"]>(kind: K) =>
    props.item.body.kind === kind ? (props.item.body as Body<K>) : undefined;
  return (
    <div class={{ item: true, fresh: props.item.fresh }} data-kind={props.item.body.kind}>
      <Switch>
        <Match when={as("user")}>{(body) => <div class="user">{body().text}</div>}</Match>
        <Match when={as("agent")}>{(body) => <Prose body={body()} />}</Match>
        <Match when={as("thought")}>{(body) => <Thought body={body()} />}</Match>
        <Match when={as("tool")}>{(body) => <Tool body={body()} />}</Match>
        <Match when={as("plan")}>{(body) => <Plan body={body()} />}</Match>
        <Match when={as("permission")}>
          {(body) => (
            <Permission body={body()} onChoose={(optionId) => answer(props.sessionId, props.item.id, optionId)} />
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

function Prose(props: { body: Body<"agent"> }): JSX.Element {
  const html = createMemo(() => renderMarkdown(props.body.text));
  return <div class={{ md: true, streaming: !props.body.done }} innerHTML={html()} onClick={openLink} />;
}

/** A block that shows one line until it is opened. */
function Fold(props: { head: JSX.Element; children: JSX.Element; class?: string }): JSX.Element {
  const [open, setOpen] = createSignal(false);
  return (
    <div class={[props.class, { fold: true, open: open() }]}>
      <button type="button" class="fold-head" aria-expanded={open() ? "true" : "false"} onClick={() => setOpen((was) => !was)}>
        <Icon name="chevron" />
        {props.head}
      </button>
      <Show when={open()}>
        <div class="fold-body">{props.children}</div>
      </Show>
    </div>
  );
}

function Thought(props: { body: Body<"thought"> }): JSX.Element {
  return (
    <Fold
      class="thought"
      head={<span class={{ shimmer: !props.body.done }}>{props.body.done ? t.item.thought : t.item.thinking}</span>}
    >
      <p class="thought-text">{props.body.text}</p>
    </Fold>
  );
}

function Tool(props: { body: Body<"tool"> }): JSX.Element {
  const diffs = createMemo(() => props.body.diffs.map((diff) => ({ diff, parsed: parseDiff(diff.patch) })));
  const added = () => diffs().reduce((sum, entry) => sum + entry.parsed.added, 0);
  const removed = () => diffs().reduce((sum, entry) => sum + entry.parsed.removed, 0);
  return (
    <Fold
      class="tool"
      head={
        <>
          <span class="tool-kind" data-tool={props.body.tool} />
          <code class="tool-title">{props.body.title}</code>
          <Show when={diffs().length > 0}>
            <span class="tool-delta">
              <b class="plus">+{added()}</b> <b class="minus">−{removed()}</b>
            </span>
          </Show>
          <span class="tool-status" data-status={props.body.status}>
            <Show when={props.body.status === "done"}>
              <Icon name="check" />
            </Show>
            <Show when={props.body.status === "failed"}>
              <Icon name="close" />
            </Show>
          </span>
        </>
      }
    >
      <Show when={props.body.detail && props.body.detail !== props.body.title}>
        <pre class="code">{props.body.detail}</pre>
      </Show>
      <For each={diffs()}>{(entry) => <Diff diff={entry.diff} lines={entry.parsed.lines} />}</For>
      <Show when={props.body.output}>
        <pre class="code output">{props.body.output}</pre>
      </Show>
    </Fold>
  );
}

function Diff(props: { diff: FileDiff; lines: ReturnType<typeof parseDiff>["lines"] }): JSX.Element {
  return (
    <figure class="diff">
      <figcaption>{props.diff.path}</figcaption>
      <pre>
        <For each={props.lines}>{(line) => <span data-line={line.kind}>{line.text || " "}</span>}</For>
      </pre>
    </figure>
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
