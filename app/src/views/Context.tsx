import { createMemo, createSignal, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { contextScale, tokenLimit } from "../lib/context";
import { reasonOf } from "../lib/format";
import { byId } from "../lib/list";
import type { ContextUsage, Session, Usage } from "../proto";
import { hub, sessionOf, setContextLimit } from "../state/hub";
import { content } from "../state/sessions";
import { t } from "../strings";
import { Button, Dialog } from "./ui";
import "../styles/context.css";

const c = t.context;
const amount = (size?: number | null) => size ? c.tokens(size) : c.unknown;
const basis = (reading: ContextUsage) => reading.input_only ? c.read : c.used;
function modelWindow(reading: ContextUsage, custom?: boolean) {
  const percent = custom && contextScale(reading)?.label;
  return amount(reading.window) + (percent ? " · " + percent : "");
}

function Weave(props: { percent?: number; usage?: Usage }): JSX.Element {
  const colors = () => {
    const { input, cached, output } = props.usage ?? { input: 0, cached: 0, output: 0 };
    if (!input && !output) return;
    const hit = 100 * Math.min(input, cached) / (input + output);
    const read = 100 * input / (input + output);
    return "linear-gradient(90deg, #43877f " + hit + "%, var(--indigo) " + hit + "% " + read + "%, #c07640 " + read + "%)";
  };
  return (
    <span class={{ "context-weave": true, unknown: props.percent === undefined }} aria-hidden="true">
      <span style={{ width: Math.min(props.percent ?? (props.usage ? 100 : 0), 100) + "%", "--usage": colors() }} />
    </span>
  );
}

export function ContextMeter(props: {
  reading?: ContextUsage; usage?: Usage; limit?: number; onOpen: () => void;
}): JSX.Element {
  const scale = createMemo(() => props.reading && contextScale(props.reading, props.limit));
  const hint = createMemo(() => {
    const value = scale(), u = props.usage, read = props.reading;
    return [
      read && basis(read) + " " + c.tokens(read.used),
      value && c.share(value.custom ? c.threshold : c.window, value.label),
      u && t.chat.usageHint(u.input, u.cached, u.output),
    ].filter(Boolean).join(" · ");
  });
  return (
    <button type="button" class={{ "reply-context": true, full: scale()?.full }}
      aria-haspopup="dialog" aria-label={c.title + " · " + hint()} title={hint()} onClick={props.onOpen}>
      <Weave percent={scale()?.percent} usage={props.usage} />
      <span>{scale()?.label}</span>
    </button>
  );
}

// A previous run may have used a different model, even in the same thread.
function latest(thread: Session) {
  const view = content.views[thread.id];
  const at = view?.turns.at(view.state === "running" || view.state === "needs_input" ? -2 : -1);
  if (view?.runId !== thread.run_id || at === undefined || at < (view.historyEnd ?? 0)) return;
  const body = view.items[at - view.start]?.body;
  const readings = body?.kind === "user" && body.stats?.contexts;
  if (readings) return readings[Object.keys(readings).at(-1) ?? ""];
}

export function ContextDialog(props: { thread: Session; reading?: ContextUsage; usage?: Usage; onClose: () => void }): JSX.Element {
  const thread = untrack(() => props.thread);
  const live = () => sessionOf(thread.id);
  const locked = () => !!thread.archived || !!live()?.archived;
  const stale = () => live()?.run_id !== thread.run_id || live()?.archive_revision !== thread.archive_revision ||
    live()?.context_limit !== thread.context_limit;
  const cli = () => byId(hub.presets, thread.preset_id)?.cli;
  const current = createMemo(() => latest(thread));
  const reading = () => props.reading ?? (props.usage ? undefined : current());
  const [mode, setMode] = createSignal<"auto" | "custom">(thread.context_limit ? "custom" : "auto");
  const [text, setText] = createSignal(String(thread.context_limit ?? ""));
  const limit = () => mode() === "custom" ? tokenLimit(text()) : undefined;
  const invalid = () => mode() === "custom" && !limit();
  const scale = createMemo(() => reading() && !invalid() ? contextScale(reading()!, limit()) : undefined);
  const [saving, setSaving] = createSignal(false);
  const [problem, setProblem] = createSignal("");
  const advice = () => {
    const size = current()?.window;
    const target = limit();
    if (mode() === "auto") return size ? c.automatic : c.missing;
    if (size && target && target >= size) return c.larger;
    const engine = cli();
    if (!target || !engine || engine === "agy") return c.warning;
    const minimum = engine === "codex" ? 32_768 : 100_000;
    if (target < minimum) return c.warning;
    return size ? c.native(t.cli[engine]) : c.pending;
  };
  const disabled = () => locked() || stale() || invalid() || saving() || hub.status !== "online" ||
    limit() === thread.context_limit;
  const submit = async (event: SubmitEvent) => {
    event.preventDefault();
    if (disabled()) return;
    setSaving(true);
    setProblem("");
    try {
      await setContextLimit(thread, limit() ?? null);
      props.onClose();
    } catch (error) {
      setProblem(reasonOf(error));
    } finally {
      setSaving(false);
    }
  };
  return (
    <Dialog title={c.title} onClose={props.onClose} compact>
      <form class="form context-settings" onSubmit={submit}>
        <Show when={reading()}>{(sample) =>
          <section class={{ "context-reading": true, full: scale()?.full }}>
            <div>
              <strong>{props.reading ? c.thisReply : c.last}</strong>
              <Show when={scale()}>{(s) =>
                <strong>{c.share(s().custom ? c.threshold : c.window, s().label)}</strong>
              }</Show>
            </div>
            <Weave percent={scale()?.percent} usage={props.usage} />
            <div><span>{basis(sample())}</span><span>{c.tokens(sample().used)}</span></div>
            <div><span>{c.window}</span><span>{modelWindow(sample(), scale()?.custom)}</span></div>
            <Show when={limit()}><div><span>{c.threshold}</span><span>{amount(limit())}</span></div></Show>
          </section>
        }</Show>
        <Show when={props.usage}>{(usage) =>
          <small class="form-note">{t.chat.usageHint(usage().input, usage().cached, usage().output)}</small>
        }</Show>
        <Show when={!locked()} fallback={<p class="form-note">{t.side.readOnly}</p>}>
          <div class="limit-bar">
            <label for="limit">{c.threshold}</label>
            <button type="button" disabled={saving()} aria-pressed={mode() === "auto" ? "true" : "false"}
              onClick={() => setMode("auto")}>{c.auto}</button>
            <input id="limit" inputmode="numeric" autocomplete="off" value={String(limit() ?? (mode() === "custom"
              ? text() : current()?.window ?? ""))} placeholder={c.auto} disabled={saving()}
              aria-invalid={invalid() ? "true" : "false"} onInput={(event) => {
                setMode("custom");
                setText(event.currentTarget.value);
              }} />
          </div>
          <input type="range" min="1024" max={Math.max(1024, current()?.window ?? 1048576)} step="1024"
            value={limit() ?? current()?.window ?? 1048576} disabled={saving()} aria-label={c.threshold}
            onInput={(event) => { setMode("custom"); setText(event.currentTarget.value); }} />
          <Show when={mode() !== "auto"}><small class="form-note">{advice()}</small></Show>
          <Show when={!saving() && (stale() ? t.side.changed : hub.status !== "online" ? t.link.hubOffline :
            invalid() && text().length ? c.invalid : problem())}>{(message) =>
            <p role="alert" class="problem">{message()}</p>
          }</Show>
          <footer class="form-foot">
            <span class="grow" />
            <Button onClick={props.onClose}>{t.common.cancel}</Button>
            <Button kind="primary" type="submit" disabled={disabled()}>{saving() ? c.saving : c.save}</Button>
          </footer>
        </Show>
      </form>
    </Dialog>
  );
}
