import { createEffect, createMemo, createSignal, For, Show, snapshot } from "solid-js";
import { reasonOf } from "../lib/format";
import { createLoad } from "../lib/load";
import type { Deadline, Schedule, Session, Wake } from "../proto";
import { sessionOf } from "../state/hub";
import { content, query, runWake, schedule } from "../state/sessions";
import { confirm } from "../state/ui";
import { changeWakeForms, wakeForms, type WakeForm } from "../state/thread";
import { t } from "../strings";
import { Icon, IconButton } from "./ui";

const w = t.wake;

function calendarTime(when: Deadline) {
  try {
    return new Date(when.at).toLocaleString(undefined, {
      timeZone: when.repeat?.zone, timeZoneName: "shortOffset", year: "numeric", month: "numeric", day: "numeric",
      hour: "numeric", minute: "2-digit", second: "2-digit",
    });
  }
  catch { return new Date(when.at).toISOString(); }
}

export function WakeTime(props: { when: Deadline }) {
  return <div class="wake-time">
    <time>{calendarTime(props.when)}</time>
    <Show when={props.when.repeat}>
      {(repeat) => <code>{repeat().cron} · {repeat().zone}</code>}
    </Show>
  </div>;
}

function localDate(at: number) {
  return new Date(at - new Date(at).getTimezoneOffset() * 60000).toISOString().slice(0, 19);
}

// Local datetime inputs do not carry an offset. Check the offsets on
// both sides of the transition, including half-hour daylight changes.
function instants(field: string): number[] {
  const local = field.length === 16 ? field + ":00" : field;
  const wall = Date.parse(local + "Z");
  if (!Number.isFinite(wall)) return [];
  const offsets = [-1, 0, 1].map((day) => new Date(wall + day * 86400000).getTimezoneOffset());
  return [...new Set(offsets)].map((offset) => wall + offset * 60000)
    .filter((at) => localDate(at) === local).sort((a, b) => a - b);
}

function offset(at: number): string {
  const minutes = -new Date(at).getTimezoneOffset();
  const two = (n: number) => String(n).padStart(2, "0");
  return `UTC${minutes < 0 ? "−" : "+"}${two(Math.floor(Math.abs(minutes) / 60))}:${two(Math.abs(minutes) % 60)}`;
}

const patterns = [
  ["0 9 * * *", w.daily], ["0 9 * * 1-5", w.weekdays], ["0 * * * *", w.hourly],
];

function Editor(props: {
  form: WakeForm;
  revision?: string;
  resume?: string;
  update: (change: Partial<WakeForm>) => void;
  stale: boolean;
  paused: boolean;
  busy: boolean;
  close: () => void;
  submit: (value: Schedule) => void;
}) {
  // Keep the original instant, including seconds and the offset of a
  // repeated hour during the autumn daylight-saving transition.
  const later = (minutes: number) => {
    const when = Date.now() + minutes * 60000;
    props.update({ when, field: localDate(when) });
  };
  const [problem, warn] = createSignal("");
  const choices = createMemo(() => instants(props.form.field));
  const selected = createMemo(() => choices().find((at) =>
    Math.floor(at / 1000) === Math.floor(props.form.when / 1000)) ?? choices()[0]);
  const save = () => {
    if (props.stale || props.busy) return;
    const { text, when, repeat, cron, zone, key } = props.form;
    if (new TextEncoder().encode(text).length > 6144) return warn(w.tooLong);
    const time = selected();
    const at = repeat ? 0 : Math.floor(when / 1000) * 1000 === time ? when : time;
    if (!repeat && !(at > Date.now())) return warn(w.future);
    warn("");
    props.submit({
      action: "save", key, revision: props.revision ?? null, resume: props.resume, text,
      when: { at, repeat: repeat ? { cron: cron.trim(), zone: zone.trim() } : null },
    });
  };
  return <form class="wake-editor" onSubmit={(event) => { event.preventDefault(); save(); }}>
    <Show when={props.resume}><p class="wake-paused">{w.unknown}</p></Show>
    <Show when={props.paused}><p class="wake-paused">{w.review}</p></Show>
    <label>{w.instruction}
      <textarea rows={4} required disabled={props.busy} maxlength="6144" value={props.form.text} placeholder={w.placeholder}
        onInput={(e) => props.update({ text: e.currentTarget.value })} />
    </label>
    <div class="thread-tools">
      <button type="button" disabled={props.busy} class={{ active: !props.form.repeat }}
        aria-pressed={props.form.repeat ? "false" : "true"}
        onClick={() => props.update({ repeat: false })}>{w.once}</button>
      <button type="button" disabled={props.busy} class={{ active: props.form.repeat }}
        aria-pressed={props.form.repeat ? "true" : "false"}
        onClick={() => props.update({ repeat: true })}>{w.repeat}</button>
    </div>
    <Show when={props.form.repeat} fallback={<>
      <label>{w.at}
        <input disabled={props.busy} type="datetime-local" step="1" required value={props.form.field}
          onInput={(e) => props.update({ field: e.currentTarget.value })} />
      </label>
      <Show when={choices().length > 1}>
        <small>{w.fold}</small>
        <div class="thread-tools wake-presets">
          <For each={choices()}>{(at, i) => <button type="button" disabled={props.busy}
            class={{ active: selected() === at }} aria-pressed={selected() === at ? "true" : "false"}
            onClick={() => props.update({ when: at })}>{w.occurrence(i() + 1, offset(at))}</button>}</For>
        </div>
      </Show>
      <div class="thread-tools wake-presets">
        <For each={[15, 30, 60]}>{(m) => <button type="button" disabled={props.busy}
          onClick={() => later(m)}>{w.later(m)}</button>}</For>
      </div>
    </>}>
      <div class="thread-tools wake-presets">
        <For each={patterns}>{([pattern, label]) => <button type="button" disabled={props.busy} class={{ active: props.form.cron === pattern }}
          onClick={() => props.update({ cron: pattern })}>{label}</button>}</For>
      </div>
      <label>{w.cron}
        <input disabled={props.busy} class="mono" required maxlength="128" value={props.form.cron}
          onInput={(e) => props.update({ cron: e.currentTarget.value })} />
        <small>{w.cronHint}</small>
      </label>
      <label>{w.zone}
        <input disabled={props.busy} class="mono" required maxlength="80" value={props.form.zone}
          onInput={(e) => props.update({ zone: e.currentTarget.value })} />
      </label>
      <p>{w.repeatHint}</p>
    </Show>
    <Show when={props.stale || problem()}><p class="problem" role="alert">{props.stale ? w.changed : problem()}</p></Show>
    <div class="thread-tools">
      <button type="button" disabled={props.busy} onClick={props.close}>{t.common.cancel}</button>
      <span class="thread-spacer" />
      <button class="btn" type="submit" disabled={props.busy || props.stale || !props.form.text.trim()}>
        {props.resume ? w.allowResume : w.save}
      </button>
    </div>
  </form>;
}

export function Wakes(props: { session: Session; machine: string }) {
  const editing = () => wakeForms[props.session.id];
  const [sending, pending] = createSignal(false);
  const busy = () => sending() || !!editing()?.saving;
  const update = (change: Partial<WakeForm>) => {
    const id = props.session.id;
    changeWakeForms((forms) => {
      if (forms[id] && !forms[id].saving) Object.assign(forms[id], change);
    });
  };
  const [error, report] = createSignal("");
  const entries = createLoad(async (_, signal) =>
    (await query(props.session.id, { kind: "wakes" }, "wakes", signal)).entries);
  let indexChange = 0;
  createEffect(() => content.daemons[props.machine] === "online"
    ? content.wakes[props.machine]?.[props.session.id]?.revision ?? "" : undefined,
    (revision) => {
      indexChange++;
      if (revision !== undefined) entries.reload();
    });
  // A firing advances the occurrence revision. Only edits replace the
  // series id. Retain the form across ordinary calendar ticks.
  const current = (base?: Wake) => base && entries.data()?.find((entry) =>
    entry.id === base.id && entry.run_id === base.run_id && entry.problem === base.problem);
  const historical = () => {
    const view = content.views[props.session.id];
    const at = view?.turns.at(-1);
    const item = at === undefined ? undefined : view.items[at - view.start];
    const body = item?.body;
    return body?.kind === "user" && !body.active && body.stats?.completed == null ? item?.id : undefined;
  };
  const start = (base?: Wake) => {
    report("");
    const { id, run_id: run } = props.session;
    const when = base?.when.at || Date.now() + 3600000;
    const repeat = base?.when.repeat;
    changeWakeForms((forms) => {
      forms[id] = {
        key: crypto.randomUUID().replaceAll("-", ""), run, base: base && snapshot(base),
        text: base?.text ?? "", when, field: localDate(when), repeat: !!repeat,
        cron: repeat?.cron ?? patterns[0][0],
        zone: repeat?.zone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC",
      };
    });
  };
  const close = () => {
    const id = props.session.id;
    changeWakeForms((forms) => { delete forms[id]; });
    report("");
  };
  const submit = async (change: Schedule) => {
    if (busy()) return;
    const session = snapshot(props.session);
    const before = indexChange;
    const key = change.action === "save" ? change.key : undefined;
    if (key) update({ saving: true });
    pending(true);
    report("");
    try {
      const updated = await schedule(session, change);
      // An index update can overtake this reply. Keep its newer read alive.
      if (before === indexChange && session.id === props.session.id && session.run_id === props.session.run_id) {
        entries.replace(updated);
      }
      if (key) changeWakeForms((forms) => {
        if (forms[session.id]?.key === key) delete forms[session.id];
      });
    } catch (err) {
      if (key) changeWakeForms((forms) => {
        if (forms[session.id]?.key === key) forms[session.id].saving = false;
      });
      report(reasonOf(err));
      entries.reload();
    } finally {
      pending(false);
    }
  };
  const run = async (entry: Wake) => {
    const { revision, when } = entry;
    const change = runWake(props.session.id, revision);
    if (!change) return report(w.wait);
    if (await confirm(when.repeat ? w.runExtra : w.runOnce, w.run)) void submit(change);
  };
  const cancel = async (revision: string) => {
    if (await confirm(w.cancelHint, w.cancel)) void submit({ action: "cancel", revision });
  };
  return <div class="thread-scroll wake-panel">
    <header><strong>{w.title}</strong>
      <Show when={!editing()}>
        <button type="button" disabled={busy()} onClick={() => start()}><Icon name="plus" />{w.new}</button>
      </Show>
    </header>
    <p>{w.info}</p>
    <Show when={error()}><p class="problem" role="alert">{error()}</p></Show>
    <Show when={entries.problem()}><p class="problem">{entries.problem()}
      <button type="button" onClick={entries.reload}>{w.retry}</button></p></Show>
    <Show keyed when={editing()}>
      {(editor) => <Editor form={editor} close={close} update={update} submit={submit}
        busy={busy() || !!editor.base && entries.busy()}
        revision={current(editor.base)?.revision} resume={historical()}
        paused={!!editor.base && (editor.base.run_id !== editor.run || !!editor.base.problem)}
        stale={editor.run !== props.session.run_id || !!editor.base && !entries.busy() && !current(editor.base)} />}
    </Show>
    <Show when={!editing()}>
      <Show when={!entries.data() && entries.busy()}><p role="status">{w.loading}</p></Show>
      <Show when={!entries.busy() && entries.data()?.length === 0}>
        <div class="wake-empty"><Icon name="wake" />{w.empty}</div>
      </Show>
      <For each={entries.data() ?? []} keyed={(entry) => entry.id}>
        {(entry) => <article class="wake-entry">
          <div>
            <Show when={entry().problem}><p class="problem">{entry().problem}</p></Show>
            <Show when={entry().problem || entry().run_id !== props.session.run_id}>
              <small class="wake-paused">{entry().watch ? w.pausedWatch : w.paused}</small>
            </Show>
            <Show when={entry().watch} fallback={<WakeTime when={entry().when} />}>
              {(watch) => <div class="wake-time">
                <strong>{Object.keys(watch().sources).length > 1 ? (watch().all ? w.all : w.any) : ""}
                  {w.events[watch().event]} · {watch().repeat ? w.repeat : w.once}</strong>
                <small>{Object.keys(watch().sources).map((id) => sessionOf(id)?.title || id.slice(0, 8)).join(" · ")}</small>
              </div>}
            </Show>
          </div>
          <p>{entry().text}</p>
          <div class="thread-tools">
            <Show when={!entry().watch}>
            <button type="button" disabled={busy() || entries.busy() || !!entry().problem || entry().run_id !== props.session.run_id}
              onClick={() => run(entry())}><Icon name="send" />{w.run}</button>
            <span class="thread-spacer" />
            <IconButton icon="edit" label={w.edit} disabled={busy() || entries.busy()} onClick={() => start(entry())} />
            </Show>
            <IconButton icon="trash" label={w.cancel} disabled={busy() || entries.busy()} onClick={() => cancel(entry().revision)} />
          </div>
        </article>}
      </For>
    </Show>
  </div>;
}
