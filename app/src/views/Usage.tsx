// Query the selected machines and project. Date and engine breakdowns stay local.
import { createEffect, createMemo, createSignal, For, onSettled, Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import { asset } from "../lib/cache";
import { projectName } from "../lib/names";
import { spanText } from "../lib/format";
import {
  activity, breakdown, calendar, harnesses, midnight, monthly, shares, trend,
  type Activity, type Calendar, type Reading, type Source, type Totals,
} from "../lib/usage";
import type { Cli, Machine } from "../proto";
import { hub, targetOfMachine } from "../state/hub";
import { ask } from "../state/sessions";
import { t } from "../strings";
import { Select } from "./pick";
import { Dialog, Icon, IconButton } from "./ui";

const u = t.usage;
const integer = new Intl.NumberFormat();
const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
const count = (n: number) => n < 100000 ? integer.format(n) : compact.format(n);
const percent = (n: number, total: number, rounded?: number) => {
  const ratio = 100 * n / total;
  if (ratio > 0 && ratio < 1) return "<1%";
  if (ratio > 99 && ratio < 100) return ">99%";
  return (rounded ?? Math.round(ratio)) + "%";
};
const shortDate = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const fullDate = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "short", day: "numeric" });
const date = (at: number, year = false) => (year ? fullDate : shortDate).format(at);
const savedAt = (at: number) => new Date(at).toLocaleString(undefined, {
  year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
});

const monthDate = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "short" });

type Status = "reading" | "current" | "offline" | "revoked" | "failed";
interface Report {
  span: Calendar;
  room?: string;
  project?: string;
  status: Status;
  reading?: Reading;
}

// A change in one machine's availability leaves every other request alone.
// The encrypted, disposable asset cache is scoped to this pairing, machine,
// enrollment and time zone. A live reply always wins a race with disk.
function History(props: {
  machine: Machine;
  project?: string;
  span: Calendar;
  year: string;
  refresh: number;
  publish: (id: string, report: Report) => void;
}) {
  const target = createMemo(() => hub.status === "online" && props.machine.online
    ? targetOfMachine(props.machine.id) : undefined);
  let previous: Report | undefined;
  createEffect(
    () => ({
      id: props.machine.id, project: props.project, room: props.machine.endpoint?.room, online: props.machine.online,
      target: target(), span: props.span, year: props.year, refresh: props.refresh, publish: props.publish,
    }),
    ({ id, room, online, target, span, year, project, publish }) => {
      const show = (status: Status, reading?: Reading) => {
        previous = { span, room, project, status, reading };
        publish(id, previous);
      };
      if (!room) return show("revoked");
      const controller = new AbortController();
      const { signal } = controller;
      const { boundaries } = span;
      const from = boundaries[0];
      const until = boundaries.at(-1)!;
      const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const cache = asset<Reading>("usage", id, "usage-v1", JSON.stringify([room, zone, year, project]));
      const connected = target?.online && online;
      let status: Status = connected ? "reading" : online ? "failed" : "offline";
      let reading = previous?.room === room && previous.span === span && previous.project === project ? previous.reading : undefined;
      show(status, reading);
      if (!reading) {
        void cache.read().then((saved) => {
          if (!saved || signal.aborted || status === "current") return;
          const { meta } = saved;
          if (meta.until <= from || meta.from >= until) return;
          reading = meta;
          show(status, reading);
        });
      }
      if (connected) {
        void ask(target, { kind: "usage", boundaries, project_id: project }, "usage", signal).then((result) => {
          if (signal.aborted || target.valid?.() === false) return;
          if (result.project_id !== project) throw new Error("Usage scope mismatch");
          status = "current";
          reading = { ...result, from, until, saved: Date.now() };
          show(status, reading);
          void cache.write(reading);
        }).catch(() => {
          if (signal.aborted) return;
          status = "failed";
          show(status, reading);
        });
      }
      return () => controller.abort();
    },
  );
  return null;
}

type MachineSource = Source & { status: Status };

function Coverage(props: { sources: MachineSource[] }) {
  const description = (source: MachineSource) => {
    const { status, reading } = source;
    const notes = [];
    if (status !== "current") notes.push(u[status]);
    if (reading) notes.push((status === "current" ? u.updated : u.saved)(savedAt(reading.saved)));
    if (reading?.partial) notes.push(u.incomplete);
    return notes.join(" · ");
  };
  const status = () => {
    const all = props.sources;
    if (all.length === 1) return description(all[0]);
    const active = all.some((source) => source.status === "reading");
    const fresh = all.filter((source) => source.status === "current").length;
    if (fresh === all.length) return u.incomplete;
    const saved = all.filter((source) => source.status !== "current" && source.reading).length;
    return (active ? u.reading : u.partial) + " · " + u.coverage(fresh, all.length) +
      (saved ? " · " + u.retained(saved) : "");
  };
  return (
    <details class="usage-sources">
      <summary>
        <Icon name="machine" />
        <span role="status">{status()}</span>
        <Icon name="down" />
      </summary>
      <For each={props.sources} keyed={(source) => source.id}>
        {(source) => <div><b>{source().name}</b><span>{description(source())}</span></div>}
      </For>
    </details>
  );
}

function Metric(props: { label: string; value?: string; caption: string; exact?: string }) {
  return (
    <div class="usage-metric" title={props.exact}>
      <dt>{props.label}</dt>
      <dd>
        <For each={(props.value ?? "—").split(/([\p{L}]+)/u)}>
          {(part) => /\p{L}/u.test(part) ? <span>{part}</span> : part}
        </For>
      </dd>
      <small>{props.value === undefined ? u.unknown : props.caption}</small>
    </div>
  );
}

function Metrics(props: { totals: Totals; active: number; selected?: number; available: boolean }) {
  const all = () => props.totals;
  const reports = (n: number) => u.reports(n, all().turns);
  return (
    <dl class="usage-metrics">
      <Metric label={u.turns} value={props.available ? count(all().turns) : undefined}
        exact={props.available ? u.count(all().turns) : undefined}
        caption={props.selected ? date(props.selected) : u.days(props.active)} />
      <Metric label={u.elapsed} value={all().timed ? spanText(all().elapsed_ms) : undefined}
        caption={reports(all().timed)} />
      <Metric label={u.input} value={all().contexts ? count(all().context) : undefined}
        exact={all().contexts ? integer.format(all().context) + " · " + reports(all().contexts) : undefined}
        caption={all().cache_base ? u.cache(percent(all().cached, all().cache_base)) : reports(all().contexts)} />
      <Metric label={u.output} value={all().outputs ? count(all().output) : undefined}
        exact={all().outputs ? integer.format(all().output) : undefined} caption={reports(all().outputs)} />
    </dl>
  );
}

function dayLabel(day: Activity) {
  return date(day.start, true) + " · " + (day.known ? u.count(day.turns) : u.missing);
}

function CalendarView(props: {
  span: Calendar;
  days: Activity[];
  peak: number;
  selected?: number;
  choose: (day?: number) => void;
}) {
  let viewport!: HTMLDivElement;
  let grid!: HTMLDivElement;
  const [preview, setPreview] = createSignal<number>();
  const [cursor, setCursor] = createSignal<number>();
  const focused = () => cursor() ?? props.selected ?? props.span.starts.at(-1);
  const current = createMemo(() => props.days.find((day) => day.start === (preview() ?? props.selected)));
  const weekdays = [0, 2, 4].map((i) =>
    new Date(2024, 0, i + 1).toLocaleDateString(undefined, { weekday: "short" }));
  createEffect(() => props.span, () => {
    setPreview(undefined);
    setCursor(undefined);
    viewport.scrollLeft = viewport.scrollWidth;
  });
  const navigate = (event: KeyboardEvent, index: number) => {
    const last = props.days.length - 1;
    const steps: Record<string, number> = {
      ArrowLeft: index - 7, ArrowRight: index + 7, ArrowUp: index - 1, ArrowDown: index + 1, Home: 0, End: last,
    };
    if (!Object.hasOwn(steps, event.key)) return;
    event.preventDefault();
    const next = Math.min(last, Math.max(0, steps[event.key]));
    (grid.children[next] as HTMLButtonElement)?.focus();
  };
  const level = (day: Activity) => day.turns ? Math.ceil(4 * Math.sqrt(day.turns / props.peak)) : 0;
  return (
    <section class="usage-activity">
      <div class="usage-heading">
        <h3>{u.history}</h3>
        <Show when={props.selected} fallback={
          <span>{date(props.span.starts[0], true)} – {date(props.span.starts.at(-1)!, true)}</span>
        }>
          {(day) => <button type="button" aria-label={u.allDays} title={u.allDays} onClick={() => props.choose()}>
            {date(day(), true)}<Icon name="close" />
          </button>}
        </Show>
      </div>
      <div class="usage-scroll" ref={viewport}>
        <div class="usage-calendar" style={{ "--weeks": props.span.weeks }}>
          <div class="usage-months" aria-hidden="true">
            <For each={props.span.months} keyed={(month) => month.start}>
              {(month) => <span style={{ "grid-column": month().column + 1 }}>
                {new Date(month().start).toLocaleDateString(undefined, { month: "short" })}
              </span>}
            </For>
          </div>
          <div class="usage-weekdays" aria-hidden="true">
            <For each={weekdays}>{(day, i) => <span style={{ "grid-row": i() * 2 + 1 }}>{day}</span>}</For>
          </div>
          <div class="usage-grid" role="group" aria-label={u.calendar} ref={grid}
            onPointerLeave={() => setPreview(undefined)} onFocusOut={() => setPreview(undefined)}>
            <For each={props.days} keyed={(day) => day.start}>
              {(day, i) => (
                <button type="button" class="usage-cell"
                  style={{ "grid-column": 1 + Math.floor(props.span.slots[i()] / 7),
                    "grid-row": 1 + props.span.slots[i()] % 7 }}
                  data-level={day().known ? level(day()) : "missing"}
                  aria-label={dayLabel(day())} aria-pressed={props.selected === day().start ? "true" : "false"}
                  tabindex={day().start === focused() ? 0 : -1}
                  onPointerEnter={(event) => { if (event.pointerType === "mouse") setPreview(day().start); }}
                  onFocus={() => { setCursor(day().start); setPreview(day().start); }}
                  onKeyDown={(event) => navigate(event, i())}
                  onClick={() => props.choose(props.selected === day().start ? undefined : day().start)}
                />
              )}
            </For>
          </div>
        </div>
      </div>
      <div class="usage-key">
        <span>{current() ? dayLabel(current()!) : u.local}</span>
        <span class="usage-scale" aria-hidden="true">{u.less}
          <For each={[0, 1, 2, 3, 4]}>{(level) => <i class="usage-cell" data-level={level} />}</For>
          {u.more}
        </span>
      </div>
    </section>
  );
}

function Share(props: {
  stats: ReturnType<typeof breakdown>;
  sources: MachineSource[];
  cli: Cli | "";
  selected?: number;
}) {
  const [group, setGroup] = createSignal<"machines" | "harnesses">("harnesses");
  const byMachine = () => props.cli || group() === "machines" && props.sources.length > 1;
  const rows = createMemo(() => (byMachine()
    ? props.sources.map(({ id, name, reading }) => ({
      id, name,
      value: reading && (props.selected === undefined ||
        props.selected >= reading.from && props.selected < reading.until)
        ? props.stats.machines.get(id) ?? 0 : undefined,
    }))
    : harnesses.map((id) => ({ id, name: t.cli[id], value: props.stats.agents.get(id) ?? 0 })))
    .sort((a, b) => (b.value ?? -1) - (a.value ?? -1)));
  const portions = createMemo(() => shares(rows().map((row) => row.value ?? 0)));
  return (
    <section class="usage-share">
      <div class="usage-heading">
        <h3>{u.share}</h3>
        <Show when={!props.cli && props.sources.length > 1} fallback={
          <span>{byMachine() ? u.machines : u.harnesses}</span>
        }>
          <Select small label={u.share} value={group()} onChange={setGroup}
            options={[{ value: "harnesses", label: u.harnesses }, { value: "machines", label: u.machines }]} />
        </Show>
      </div>
      <div class="usage-proportions">
        <For each={rows()} keyed={(row) => row.id}>
          {(row, index) => (
            <div data-cli={row().id} class={{ empty: row().value === 0 }}>
              <span title={row().name}>{row().name}</span>
              <div class="usage-track" aria-hidden="true">
                <i style={{ width: (row().value ?? 0) / (props.stats.totals.turns || 1) * 100 + "%" }} />
              </div>
              <b>{row().value === undefined ? "—" : integer.format(row().value!)}</b>
              <span>{row().value === undefined || !props.stats.totals.turns ? "—" :
                percent(row().value!, props.stats.totals.turns, portions()[index()])}</span>
            </div>
          )}
        </For>
      </div>
    </section>
  );
}

function Trend(props: { days: Activity[]; selected?: number; complete: boolean }) {
  const [mode, setMode] = createSignal<"recent" | "monthly">("recent");
  const [preview, setPreview] = createSignal<number>();
  const recent = createMemo(() => trend(props.days, props.selected));
  const byMonth = () => mode() === "monthly";
  const bars = createMemo(() => byMonth() ? monthly(props.days) : recent().days);
  const peak = createMemo(() => byMonth()
    ? Math.max(1, ...bars().map((bar) => bar.known ? bar.turns : 0)) : recent().peak);
  const total = createMemo(() => bars().every((bar) => bar.known)
    ? bars().reduce((sum, bar) => sum + bar.turns, 0) : undefined);
  const active = () => preview() === undefined ? undefined : bars()[preview()!];
  const label = (bar: ReturnType<typeof bars>[number]) =>
    (byMonth() ? monthDate.format(bar.start) : date(bar.start)) + " · " + (bar.known ? u.count(bar.turns) : u.missing);
  const last = () => bars().length - 1;
  const range = () => byMonth() ? props.days : recent().days;
  const seek = (event: KeyboardEvent) => {
    const index = preview() ?? last();
    switch (event.key) {
      case "ArrowLeft": setPreview(Math.max(0, index - 1)); break;
      case "ArrowRight": setPreview(Math.min(last(), index + 1)); break;
      case "Home": setPreview(0); break;
      case "End": setPreview(last()); break;
      default: return;
    }
    event.preventDefault();
  };
  createEffect(bars, () => setPreview(undefined));
  return (
    <section class="usage-trend">
      <div class="usage-heading">
        <h3>{u.trend}</h3>
        <Select small label={u.trend} value={mode()} onChange={setMode}
          options={[{ value: "recent", label: u.last(recent().days.length) }, { value: "monthly", label: u.monthly }]} />
      </div>
      <div class="usage-chart" role="slider" tabindex="0" aria-orientation="horizontal"
        aria-label={u.trend} aria-description={u.trendBrowse} aria-valuemin="1" aria-valuemax={bars().length}
        aria-valuenow={(preview() ?? last()) + 1} aria-valuetext={label(active() ?? bars()[last()])}
        onFocus={() => setPreview(last())} onBlur={() => setPreview(undefined)} onKeyDown={seek}
        onPointerLeave={() => setPreview(undefined)}>
        <For each={bars()} keyed={(bar) => bar.start}>
          {(bar, i) => <span onPointerEnter={(event) => { if (event.pointerType === "mouse") setPreview(i()); }}
            onClick={() => setPreview(i())} class={{
              recent: byMonth() || i() >= bars().length - 14, empty: !bar().turns, missing: !bar().known,
              active: preview() === i(),
            }}><i style={{ height: bar().known ? bar().turns / peak() * 100 + "%" : "0" }} /></span>}
        </For>
      </div>
      <div class="usage-axis" aria-hidden="true">
        <span>{date(range()[0].start)}</span>
        <b>{active() && label(active()!)}</b>
        <span>{date(range().at(-1)!.start)}</span>
      </div>
      <div class="usage-comparison">
        <Show when={byMonth()} fallback={
          <>
            <span>{u.last(Math.min(14, recent().days.length))} · <b>{recent().recent === undefined
              ? "—" : u.count(recent().recent!)}</b></span>
            <Show when={props.complete && recent().change !== undefined}>
              <span>{u.previous(recent().change!)}</span>
            </Show>
          </>
        }>
          <span>{u.periodTotal} · <b>{total() === undefined ? "—" : u.count(total()!)}</b></span>
        </Show>
      </div>
    </section>
  );
}

function Measurements(props: { totals: Totals }) {
  return (
    <details class="usage-notes">
      <summary>{u.measurements}<Icon name="down" /></summary>
      <p>{u.scope}</p>
      <p>{u.timing}</p>
      <p>{u.tokens}</p>
      <Show when={props.totals.cache_base}>
        <p>{u.cacheDetail(props.totals.cached, props.totals.cache_base)}</p>
      </Show>
    </details>
  );
}

export function UsageDialog(props: { onClose: () => void }): JSX.Element {
  const [project, setProject] = createSignal("");
  const [machine, setMachine] = createSignal("");
  const [cli, setCli] = createSignal<Cli | "">("");
  const [year, setYear] = createSignal("");
  const [today, setToday] = createSignal(midnight());
  const [selected, choose] = createSignal<number>();
  const [refresh, reload] = createSignal(0);
  const [reports, setReports] = createSignal(new Map<string, Report>());
  const [earliest, setEarliest] = createSignal(midnight());
  const span = createMemo(() => calendar(today(), year()));
  const day = createMemo(() => span().starts.find((at) => at === selected()));
  const publish = (id: string, report: Report) => {
    const first = report.reading?.earliest;
    if (first) setEarliest((was) => Math.min(was, first));
    setReports((was) => new Map(was).set(id, report));
  };
  const years = createMemo(() => {
    const latest = new Date(today()).getFullYear();
    const oldest = new Date(earliest()).getFullYear();
    return [{ value: "", label: u.recent }, ...Array.from({ length: latest - oldest + 1 }, (_, i) => ({
      value: String(latest - i), label: String(latest - i),
    }))];
  });
  const current = createMemo(() => hub.machines.some((m) => m.id === machine()) ? machine() : "");
  const projects = createMemo(() => hub.projects.filter((p) => !current() || p.machine_id === current()));
  const scope = createMemo(() => projects().find((p) => p.id === project()));
  const machines = createMemo(() => {
    const id = scope()?.machine_id ?? current();
    return hub.machines.filter((m) => !id || m.id === id);
  });
  const sources = createMemo((): MachineSource[] => machines()
    .map(({ id, name, endpoint }) => {
      const report = reports().get(id);
      const same = report?.span === span() && report.room === endpoint?.room && report.project === scope()?.id;
      return { id, name, status: same ? report.status : "reading", reading: same ? report.reading : undefined };
    }));
  const loading = () => sources().some((source) => source.status === "reading");
  const complete = () => sources().every((source) => source.status === "current" && !source.reading?.partial);
  const available = () => sources().some((source) => !!source.reading);
  const data = createMemo(() => activity(span(), sources(), cli()));
  const stats = createMemo(() => breakdown(data(), day()));
  const measured = () => !day() || data().days.some((one) => one.start === day() && one.known);
  // A sleeping phone can miss the midnight timer.
  onSettled(() => {
    let timer: number;
    const update = () => {
      window.clearTimeout(timer);
      const now = new Date();
      setToday(midnight(now));
      timer = window.setTimeout(update, midnight(now, 1) - now.getTime());
    };
    update();
    document.addEventListener("visibilitychange", update);
    return () => {
      document.removeEventListener("visibilitychange", update);
      window.clearTimeout(timer);
    };
  });
  return (
    <Dialog title={u.title} onClose={props.onClose}>
      <div class="usage">
        <For each={machines()} keyed={(one) => one.id}>
          {(one) => <History machine={one()} project={scope()?.id} span={span()} year={year()}
            refresh={refresh()} publish={publish} />}
        </For>
        <div class="usage-controls">
          <Select small label={u.machines} value={current()} onChange={(id) => { setMachine(id); setProject(""); }}
            options={[{ value: "", label: u.allMachines, icon: "machine" },
              ...hub.machines.map((m) => ({ value: m.id, label: m.name, icon: "machine" as const }))]} />
          <Select small label={u.projects} value={scope()?.id ?? ""} onChange={setProject}
            options={[{ value: "", label: u.allProjects, icon: "folder" },
              ...projects().map((p) => ({
                value: p.id, icon: "folder" as const,
                label: projectName(p),
                note: current() ? p.cwd : hub.machines.find((m) => m.id === p.machine_id)?.name,
              }))]} />
          <Select<Cli | ""> small label={u.harnesses} value={cli()} onChange={setCli}
            options={[{ value: "", label: u.allHarnesses, icon: "shuttle" },
              ...harnesses.map((id) => ({ value: id, label: t.cli[id], icon: "shuttle" as const }))]} />
          <Select small label={u.period} value={year()} options={years()}
            onChange={(value) => { choose(undefined); setYear(value); }} />
          <IconButton icon="refresh" label={u.refresh} onClick={() => reload((n) => n + 1)}
            disabled={!machines().some((one) => one.online && one.endpoint)} />
        </div>
        <Show when={!complete()}><Coverage sources={sources()} /></Show>
        <Show when={available()} fallback={
          <p class="usage-empty" role="status">
            {!hub.loaded || loading() ? u.reading : !sources().length ? u.noMachines : u.unavailable}
          </p>
        }>
          <div class="usage-main">
            <Metrics totals={stats().totals} selected={day()} active={stats().active} available={measured()} />
            <Show when={stats().totals.windows}>
              {(n) => <p class="usage-window">
                {t.cli.agy} · {u.window(integer.format(Math.round(stats().totals.used / n())))} · {u.count(n())}
              </p>}
            </Show>
            <CalendarView span={span()} days={data().days} peak={data().peak} selected={day()} choose={choose} />
          </div>
          <Show when={data().peak > 0 && measured()} fallback={
            <p class="usage-empty">{measured() ? u.empty : u.missing}</p>
          }>
            <div class="usage-split">
              <Share stats={stats()} sources={sources()} cli={cli()} selected={day()} />
              <Trend days={data().days} selected={day()} complete={complete()} />
            </div>
          </Show>
          <Measurements totals={stats().totals} />
        </Show>
      </div>
    </Dialog>
  );
}
