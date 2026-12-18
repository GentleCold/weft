import { createMemo, createSignal, Show } from "solid-js";
import type { RemoteRecord } from "../proto";
import { hub, sessionOf, stopRemote } from "../state/hub";
import { select } from "../state/ui";
import { t } from "../strings";
import { Icon } from "./ui";

const r = t.remote;
const machine = (id: string) => hub.machines.find((m) => m.id === id);
const available = (id: string) => {
  const m = machine(id);
  return m?.online && m.endpoint && !m.endpoint.isolated;
};

// Show each argument and invisible direction controls literally. Output
// belongs to a remote process and must never become Markdown or a link.
const visible = (s: string) => s.replace(/[\p{Cf}\u2028\u2029]/gu,
  (c) => "\\u{" + c.codePointAt(0)!.toString(16) + "}");

function Result(props: { record: RemoteRecord }) {
  const output = createMemo(() => {
    try {
      const result = JSON.parse(props.record.result);
      if (typeof result?.stdout === "string" && typeof result.stderr === "string") {
        return [
          r.exit + " " + (Number.isInteger(result.exit) ? result.exit : "—"),
          result.truncated ? r.truncated : "",
          result.stdout && r.output + "\n" + result.stdout,
          result.stderr && r.error + "\n" + result.stderr,
        ].filter(Boolean).join("\n");
      }
    } catch { /* An error message is already plain text. */ }
    return props.record.result;
  });
  return <pre class="code ask-detail" dir="ltr">{visible(output())}</pre>;
}

export function RemoteCard(props: { session: string; record: RemoteRecord }) {
  const ticket = () => props.record.ticket;
  const job = () => ticket().request;
  const operation = () => job().kind;
  const action = () => props.record.action;
  const state = () => props.record.state;
  const running = () => state() === "running" || state() === "connecting";
  const source = () => sessionOf(job().source.id);
  const valid = () => {
    const s = source();
    return hub.status === "online" && s && s.id === props.session && !s.archived && !s.needs_access &&
      s.run_id === job().source.run_id && (s.archive_revision ?? 0) === job().source.archive_seen &&
      hub.presets.find((p) => p.id === s.preset_id)?.machine_id === job().from &&
      available(job().from) && available(job().to);
  };
  const [expanded, setExpanded] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [failed, setFailed] = createSignal(false);
  const submit = async () => {
    if (busy() || !valid()) return;
    setBusy(true);
    const ok = await stopRemote(props.record);
    setFailed(!ok);
    setBusy(false);
  };
  const details = () => <>
    <div class="remote-info">
      <span>{r.source}</span>
      <bdi>{machine(job().from)?.name} · {source()?.title || job().source.id}</bdi>
      <code>{job().source.id}</code>
      <span>{r.destination}</span><bdi>{ticket().machine}</bdi><code>{job().to}</code>
      <Show when={ticket().project}>{(p) => <>
        <span>{r.directory} · <bdi>{p().name}</bdi></span><code dir="ltr">{visible(p().cwd)}</code>
      </>}</Show>
      <Show when={ticket().preset}><span>{r.preset}</span><bdi>{ticket().preset}</bdi></Show>
      <Show when={operation() === "create"}>
        <span>{r.thread}</span><bdi>{visible(action().title)}</bdi>
        <span>{r.prompt}</span><pre>{visible(action().prompt)}</pre>
      </Show>
      <Show when={operation() === "exec"}>
        <span>{r.command}</span><pre dir="ltr">{visible(JSON.stringify(action().argv))}</pre>
      </Show>
    </div>
    <Show when={props.record.result}><Result record={props.record} /></Show>
    <Show when={operation() === "create" && sessionOf(job().request_id)}>
      <button type="button" class="btn" onClick={() => select(job().request_id)}>{r.open}</button>
    </Show>
  </>;
  return <section class="ask remote-card" data-state={state()}>
    <div class="ask-head">
      <Icon name="network" />
      <strong class="ask-text">{r.operations[operation()]} · <bdi>{ticket().machine}</bdi></strong>
      <span role="status">{r.states[state()]}</span>
    </div>
    <Show when={running()} fallback={
      <details onToggle={(event) => setExpanded(event.currentTarget.open)}>
        <summary>{props.record.result ? r.result : r.details}</summary>
        <Show when={expanded()}>{details()}</Show>
      </details>
    }>{details()}</Show>
    <Show when={running()}>
      <div class="ask-foot"><button class="btn" type="button" disabled={busy() || !valid()}
        onClick={() => void submit()}>{busy() ? r.wait : r.stop}</button></div>
    </Show>
    <Show when={failed() || state() === "unconfirmed"}>
      <p class="problem" role="alert">{failed() ? r.changed : r.unknown}</p>
    </Show>
    <Show when={state() === "cancelled"}><p>{r.stopping}</p></Show>
  </section>;
}
