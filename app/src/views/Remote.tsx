import { createMemo, createSignal, For, Show } from "solid-js";
import type { Item, RemoteRecord, RemoteScope } from "../proto";
import { decideRemote, hub, remoteGrants, revokeRemote, sessionOf, stopRemote } from "../state/hub";
import { related } from "../state/related";
import { content, readTail } from "../state/sessions";
import { select } from "../state/ui";
import { t } from "../strings";
import { Select } from "./pick";
import { Icon, IconButton } from "./ui";

const r = t.remote;
const scopeOptions = (["once", "turn", "thread"] as const).map((value) => ({ value, label: r.scopes[value] }));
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

export function RemoteCard(props: { session: string; record: RemoteRecord; ready: boolean }) {
  const ticket = () => props.record.ticket;
  const job = () => ticket().request;
  const operation = () => job().kind;
  const action = () => props.record.action;
  const state = () => props.record.state;
  const pending = () => state() === "pending";
  const running = () => state() === "running" || state() === "connecting";
  const source = () => sessionOf(job().source.id);
  const valid = () => {
    const s = source();
    return hub.status === "online" && s && s.id === props.session && !s.archived && !s.needs_access &&
      s.run_id === job().source.run_id && (s.archive_revision ?? 0) === job().source.archive_seen &&
      hub.presets.find((p) => p.id === s.preset_id)?.machine_id === job().from &&
      available(job().from) && available(job().to);
  };
  const [scope, setScope] = createSignal<RemoteScope>("once");
  const [expanded, setExpanded] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [failed, setFailed] = createSignal(false);
  const submit = async (decision?: RemoteScope | null) => {
    if (busy() || !valid() || (decision !== undefined && !props.ready)) return;
    setBusy(true);
    const ok = await (decision === undefined ? stopRemote(props.record) : decideRemote(props.record, decision));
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
      <Show when={props.record.scope}>{(held) => <span>{r.scopes[held()]}</span>}</Show>
    </div>
    <Show when={pending() || running()} fallback={
      <details onToggle={(event) => setExpanded(event.currentTarget.open)}>
        <summary>{props.record.result ? r.result : r.details}</summary>
        <Show when={expanded()}>{details()}</Show>
      </details>
    }>{details()}</Show>
    <Show when={pending()}>
      <p>{operation() === "exec" ? r.warning : operation() === "create" ? r.create : r.list}</p>
      <div class="ask-foot">
        <Show when={operation() !== "create"} fallback={<span>{r.scopes.once}</span>}>
          <Select value={scope()} options={scopeOptions} label={r.scope} lead={r.scope}
            onChange={setScope} disabled={busy()} small />
        </Show>
        <Show when={operation() === "exec" && scope() !== "once"}><p>{r.wide}</p></Show>
        <button type="button" class="btn" data-style="deny" disabled={busy() || !props.ready || !valid()}
          onClick={() => void submit(null)}>{r.deny}</button>
        <button type="button" class="btn" data-style="allow" disabled={busy() || !props.ready || !valid()}
          onClick={() => void submit(operation() === "create" ? "once" : scope())}>
          {busy() ? r.wait : r.allow + " · " + r.scopes[operation() === "create" ? "once" : scope()]}
        </button>
      </div>
    </Show>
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

function recordOf(item: Item) {
  return item.body.kind === "permission" && item.body.proposal?.action === "remote"
    ? item.body.proposal.record : undefined;
}

export function RemotePanel(props: { id: string; close: () => void }) {
  const earlier = related(props.id, "remote");
  const [revoking, setRevoking] = createSignal("");
  const [failed, setFailed] = createSignal(false);
  const revoke = async (id: string) => {
    setRevoking(id);
    setFailed(!await revokeRemote(id));
    setRevoking("");
  };
  const grants = createMemo(() => remoteGrants().filter((grant) => grant.source.id === props.id));
  const history = createMemo(() => {
    const past = earlier.items();
    return readTail(props.id, (items) => past.concat(items.filter(recordOf)).reverse());
  });
  return <div class="thread-scroll remote-panel">
    <div class="thread-tools">
      <strong>{r.title}</strong><span class="thread-spacer" />
      <IconButton icon="close" label={t.common.close} onClick={props.close} />
    </div>
    <h3>{r.grants}</h3>
    <Show when={hub.status === "online"} fallback={<p>{t.link.hubOffline}</p>}>
      <For each={grants()} keyed={(g) => g.id} fallback={<p>{r.none}</p>}>{(g) =>
        <div class="remote-grant">
          <strong>{r.operations[g().kind]} · {r.scopes[g().turn ? "turn" : "thread"]}</strong>
          <bdi>{machine(g().to)?.name}</bdi><code>{g().to}</code>
          <Show when={g().project}>{(project) => <code>{visible(project().cwd)}</code>}</Show>
          <button class="btn" type="button" disabled={!!revoking()} onClick={() => void revoke(g().id)}>
            {revoking() === g().id ? r.wait : r.revoke}
          </button>
        </div>
      }</For>
    </Show>
    <Show when={failed()}><p class="problem" role="alert">{r.changed}</p></Show>
    <Show when={grants().length}><p>{r.grantHint}</p></Show>
    <h3>{r.history}</h3>
    <For each={history()} keyed={(item) => item.id}>{(item) =>
      <Show when={recordOf(item())}>{(record) => <>
        <time>{new Date(item().at).toLocaleString()}</time>
        <RemoteCard session={props.id} record={record()}
          ready={!!content.views[props.id]?.attention?.some((row) => row.id === item().id)} />
      </>}</Show>
    }</For>
    <Show when={earlier.pending()}><p>{r.loading}</p></Show>
    <Show when={!earlier.pending() && !history().length && !earlier.failed()}><p>{r.empty}</p></Show>
    <Show when={earlier.more() || earlier.failed()}>
      <button type="button" class="btn" onClick={earlier.retry}>{earlier.failed() ? t.wake.retry : r.earlier}</button>
    </Show>
  </div>;
}
