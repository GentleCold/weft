import assert from "node:assert/strict";
import { test } from "node:test";
import { activity, breakdown, calendar, monthly, shares, trend } from "../src/lib/usage.ts";

const local = (year, month, day) => new Date(year, month - 1, day).getTime();
const day = (start, turns = 1, known = true) => ({ start, known, turns });

test("a rolling year groups partial months separately and never fills a missing day with zero", () => {
  const span = calendar(local(2026, 12, 18), "");
  const days = span.starts.map((start) => day(start));
  const all = monthly(days);
  assert.equal(all.length, 13);
  assert.deepEqual(all[0], day(local(2025, 12, 1), 13));
  assert.deepEqual(all.at(-1), day(local(2026, 12, 1), 18));
  assert.equal(all.reduce((n, month) => n + month.turns, 0), 365);
  days[19].known = false;
  assert.equal(monthly(days)[1].known, false);
  assert.equal(monthly(days)[0].known, true);
  assert.equal(monthly(calendar(local(2026, 1, 1), "2024").starts.map((at) => day(at)))[1].turns, 29);
});

test("daily comparison ends on the selected date and requires both complete intervals", () => {
  const days = Array.from({ length: 35 }, (_, i) => day(i + 1, i < 14 ? 1 : 3));
  const early = trend(days, 4);
  assert.equal(early.recent, 4);
  assert.equal(early.change, undefined);
  assert.equal(trend(days, 28).change, 28);
  days[1].known = false;
  assert.equal(trend(days, 28).change, undefined);
  assert.equal(trend(days, 28).recent, 42);
  days[27].known = false;
  assert.equal(trend(days, 28).recent, undefined);
});

test("window occupancy stays separate from token totals and percentages sum to 100", () => {
  const span = calendar(local(2026, 3, 12), "2026");
  const base = { start: span.starts[0], timed: 1, elapsed_ms: 1234, outputs: 0, output: 0,
    contexts: 1, cache_base: 0, cached: 0, turns: 1 };
  const sources = [{ id: "a", reading: { from: base.start, until: span.boundaries.at(-1), days: [
    { ...base, cli: "codex", context: 100, outputs: 1, output: 12 },
    { ...base, cli: "agy", context: 400 },
  ] } }];
  const all = breakdown(activity(span, sources, ""));
  assert.equal(all.totals.context, 100);
  assert.equal(all.totals.used / all.totals.windows, 400);
  assert.equal(all.totals.output, 12);
  assert.equal(breakdown(activity(span, sources, "agy")).totals.contexts, 0);
  assert.deepEqual(shares([1, 1, 1]), [34, 33, 33]);
});
