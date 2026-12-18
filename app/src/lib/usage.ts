// Calendar arithmetic and aggregation for the usage dialog. Keep the CLI's
// last-context readings separate from additive, per-turn output counts.
import type { Cli, Reply, UsageDay } from "../proto";

export const harnesses: Cli[] = ["claude", "codex", "agy"];
export type UsageReport = Extract<Reply, { kind: "usage" }>;
export type Reading = UsageReport & { from: number; until: number; saved: number };
export type Totals = Omit<UsageDay, "start" | "cli"> & { windows: number; used: number };
export type Activity = Totals & { start: number; known: boolean };

export function midnight(now = new Date(), days = 0): number {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + days).getTime();
}

export function calendar(today: number, year: string) {
  const now = new Date(today);
  const first = year ? new Date(Number(year), 0, 1) : new Date(midnight(now, -364));
  const last = year ? Math.min(today, new Date(Number(year), 11, 31).getTime()) : today;
  const lead = (first.getDay() + 6) % 7;
  const boundaries: number[] = [];
  const slots: number[] = [];
  // Construct each date independently. Adding 24 hours or carrying a
  // normalized 01:00 forward from a missing midnight shifts later days.
  for (let offset = 0; ; offset++) {
    const date = midnight(first, offset);
    if (date !== boundaries.at(-1)) boundaries.push(date);
    if (date > last) break;
    // Where an entire local date was skipped, leave its weekday blank.
    slots[boundaries.length - 1] = lead + offset;
  }
  const starts = boundaries.slice(0, -1);
  const weeks = Math.floor(slots.at(-1)! / 7) + 1;
  const months: { start: number; column: number }[] = [];
  for (const [index, start] of starts.entries()) {
    if (index && new Date(start).getDate() !== 1) continue;
    const column = Math.floor(slots[index] / 7);
    if (column && weeks - column < 2) continue;
    if (months.length && column - months.at(-1)!.column < 3) months.pop();
    months.push({ start, column });
  }
  return { boundaries, starts, slots, weeks, months };
}

export type Calendar = ReturnType<typeof calendar>;

function empty(): Totals {
  return {
    turns: 0, timed: 0, elapsed_ms: 0, outputs: 0, output: 0, contexts: 0, context: 0, windows: 0, used: 0,
    cache_base: 0, cached: 0,
  };
}

function add(to: Totals, day: UsageDay) {
  to.turns += day.turns;
  to.timed += day.timed;
  to.elapsed_ms += day.elapsed_ms;
  to.outputs += day.outputs;
  to.output += day.output;
  // ACP only reports occupied window space. It cannot be averaged
  // together with a model's last input-token reading.
  if (day.cli === "agy") {
    to.windows += day.contexts;
    to.used += day.context;
  } else {
    to.contexts += day.contexts;
    to.context += day.context;
  }
  to.cache_base += day.cache_base;
  to.cached += day.cached;
}

export interface Source {
  id: string;
  name: string;
  reading?: Reading;
}

/** A missing interval is different from a day with no turns. Cached
 * rolling windows can end before today when a machine is offline. */
export function activity(span: Calendar, sources: Source[], cli: Cli | "") {
  const days = span.starts.map((start) => ({ ...empty(), start, known: false }));
  const byDate = new Map(days.map((day) => [day.start, day]));
  const records: (UsageDay & { machine: string })[] = [];
  for (const { id, reading } of sources) {
    if (!reading) continue;
    for (const day of days) {
      if (day.start >= reading.from && day.start < reading.until) day.known = true;
    }
    for (const row of reading.days) {
      if (cli && row.cli !== cli) continue;
      const day = byDate.get(row.start);
      if (!day) continue;
      add(day, row);
      records.push({ ...row, machine: id });
    }
  }
  return { days, records, peak: Math.max(...days.map((day) => day.turns)) };
}

export function breakdown(data: ReturnType<typeof activity>, selected?: number) {
  const totals = empty();
  const machines = new Map<string, number>();
  const agents = new Map<Cli, number>();
  const active = new Set<number>();
  for (const row of data.records) {
    if (selected !== undefined && row.start !== selected) continue;
    add(totals, row);
    active.add(row.start);
    machines.set(row.machine, (machines.get(row.machine) ?? 0) + row.turns);
    agents.set(row.cli, (agents.get(row.cli) ?? 0) + row.turns);
  }
  return { totals, machines, agents, active: active.size };
}

/** Assign leftover percentage points to the largest fractional shares. */
export function shares(counts: number[]) {
  const total = counts.reduce((sum, n) => sum + n, 0);
  const raw = counts.map((n) => 100 * n / (total || 1));
  const rounded = raw.map(Math.floor);
  if (!total) return rounded;
  const remaining = 100 - rounded.reduce((sum, n) => sum + n, 0);
  const order = raw.map((n, i) => ({ i, fraction: n - rounded[i] }))
    .sort((a, b) => b.fraction - a.fraction);
  for (const { i } of order.slice(0, remaining)) rounded[i]++;
  return rounded;
}

/** Two adjacent fortnights ending on the chosen date. Do not use zeros
 * for days outside the visible history. */
export function trend(days: Activity[], selected?: number) {
  const end = selected === undefined ? days.length : days.findIndex((day) => day.start === selected) + 1;
  const window = days.slice(Math.max(0, end - 28), end);
  const sum = (rows: Activity[]) => rows.reduce((total, row) => total + row.turns, 0);
  const latest = window.slice(-14);
  const recent = latest.every((day) => day.known) ? sum(latest) : undefined;
  const previous = sum(window.slice(0, -14));
  const change = recent !== undefined && window.length === 28 && window.every((day) => day.known)
    ? recent - previous : undefined;
  return { days: window, peak: Math.max(1, ...window.map((day) => day.turns)), recent, change };
}

/** Calendar months in the chosen range. A rolling year can contain two
 * partial months with the same name, a year apart. */
export function monthly(days: Activity[]) {
  const months: { start: number; turns: number; known: boolean }[] = [];
  for (const day of days) {
    const date = new Date(day.start);
    const start = new Date(date.getFullYear(), date.getMonth(), 1).getTime();
    if (months.at(-1)?.start !== start) months.push({ start, turns: 0, known: true });
    const month = months.at(-1)!;
    month.turns += day.turns;
    month.known &&= day.known;
  }
  return months;
}
