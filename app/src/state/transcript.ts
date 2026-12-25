// Older rows belong to the reader. They never enter the outbox, live
// cursor, read receipts or the writable cache of a different window.
import { createEffect, createMemo, createSignal, snapshot, untrack } from "solid-js";

import { asset } from "../lib/cache";
import { itemSize } from "../lib/history";
import { promptPositions } from "./positions";
import { lowerBound } from "../lib/list";
import { startsTurn, StepIndex } from "../lib/steps";
import type { HistoryCursor, Reply } from "../proto";
import { content, historyRun, liveIndex, query, type SessionView, type Transcript, type ViewItem } from "./sessions";

type Slice = Extract<Reply, { kind: "history" }>;
type Chunk = { rows: ViewItem[]; bytes: number; cursor?: HistoryCursor };
type Past = { chunks: Chunk[]; epoch: number };
const LIMIT = 2 << 20;

// Keep the new page and its neighbour even for a single oversized message.
// Dropping the far edge never changes the identity of retained rows.
function join(previous: Chunk[], page: Chunk, cursor: HistoryCursor) {
  if ("around" in cursor) return [page];
  const up = "before" in cursor;
  const chunks = up ? [page, ...previous] : [...previous, page];
  let bytes = chunks.reduce((sum, part) => sum + part.bytes, 0);
  while (chunks.length > 2 && (bytes > LIMIT || chunks.length > 8)) {
    bytes -= (up ? chunks.pop() : chunks.shift())!.bytes;
  }
  return chunks;
}

function valid(page: Slice, cursor: HistoryCursor) {
  const { items, len, through } = page;
  if (!Number.isSafeInteger(len) || !Number.isSafeInteger(through) || !items.length) return false;
  const start = items[0].ord;
  if (!Number.isSafeInteger(start) || start < 0 || start + items.length > len) return false;
  if ("before" in cursor ? start + items.length !== cursor.before :
      "from" in cursor ? start !== cursor.from : items.at(-1)!.id !== cursor.around) return false;
  const ids = new Set<string>();
  for (const [i, item] of items.entries()) {
    if (item.ord !== start + i || ids.has(item.id) || !Number.isSafeInteger(item.seq) || item.seq > through) return false;
    ids.add(item.id);
  }
  return true;
}

export function createTranscript(id: string, reading: () => string | undefined) {
  const live = () => content.views[id];
  const [past, setPast] = createSignal<Past>();
  createEffect(() => live() && liveIndex(id), (index) => {
    if (!index) return;
    // Compaction must not make the user download the answer they are
    // reading a second time. Keep just the anchor and its neighbours.
    const detach = (view: SessionView, count: number) => {
      const key = reading();
      const ord = key && index.ords.get(key);
      if (typeof ord !== "number") return;
      const at = ord - view.start;
      if (at < 0 || at >= count) return;
      let first = at, end = at + 1;
      let bytes = 0;
      while (first > 0 && first > at - 24 && bytes + index.sizes[first - 1] <= 128 << 10) bytes += index.sizes[--first];
      while (end < count && end <= at + 24 && bytes + index.sizes[end] <= 256 << 10) bytes += index.sizes[end++];
      const rows = view.items.slice(first, end).map((row) => snapshot(row));
      setPast({ chunks: [{ rows, bytes: bytes + index.sizes[at] }], epoch: view.epoch });
    };
    index.detach = detach;
    return () => { if (index.detach === detach) index.detach = undefined; };
  });
  const retained = () => {
    const saved = past();
    return saved && saved.epoch === live()?.epoch ? saved.chunks : undefined;
  };
  createEffect(retained, (chunks) => {
    const index = liveIndex(id);
    if (!index || !chunks) return;
    const keys = new Set<string>();
    for (const chunk of chunks) for (const item of chunk.rows) keys.add(item.id);
    index.reading = keys;
    return () => { if (index.reading === keys) index.reading = undefined; };
  });
  const recent = () => live()?.start ?? 0;
  const end = () => (retained()?.at(-1)?.rows.at(-1)?.ord ?? recent() - 1) + 1;
  const reachesLive = () => end() === recent();

  // Reuse the incremental live index until the user actually scrolls back.
  // Text streams in place. Only structural changes rebuild a joined page.
  const outside = createMemo(() => {
    const first = retained()?.[0]?.rows[0].ord ?? recent();
    return reachesLive() ? live()?.activeAgents?.filter((card) => card.ord < first) ?? [] : [];
  }, { equals: (a, b) => a.length === b.length && a.every((row, i) => row.id === b[i].id && row.ord === b[i].ord) });
  const current = createMemo(() => {
    const chunks = retained();
    const view = live();
    if (!chunks || reachesLive()) void view?.rev;
    const index = liveIndex(id);
    if (!view || !index) return;
    const parents = outside();
    if (!chunks && !parents.length) return { data: view as Transcript, index };
    const joined = reachesLive();
    return untrack(() => {
      const items = chunks?.flatMap((chunk) => chunk.rows) ?? [];
      if (joined) for (const item of view.items) items.push(item);
      // Resolve ownership without pretending an off-page card is navigable.
      const ords = new Map(parents.map((card) => [card.id, card.ord]));
      const steps = new StepIndex();
      const sizes: number[] = [];
      const turns: number[] = [];
      for (const item of items) {
        steps.put(item, undefined, ords);
        ords.set(item.id, item.ord);
        sizes.push(itemSize(item));
        if (startsTurn(item)) turns.push(item.ord);
      }
      for (const card of parents) ords.delete(card.id);
      return { data: { items, turns, start: items[0]?.ord ?? view.start }, index: { ords, steps, sizes } };
    });
  });
  const start = () => current()?.data.start ?? 0;
  const items = () => current()?.data.items ?? [];
  const turns = () => current()?.data.turns ?? [];
  const item = (ord: number) => items()[ord - start()];
  const position = (key: string) => current()?.index.ords.get(key);
  const latest = () => setPast(undefined);
  const pageAt = (id: string) => {
    const ord = position(id);
    if (ord === undefined) return;
    return retained()?.find(({ rows }) => rows[0].ord <= ord && rows.at(-1)!.ord >= ord)?.cursor;
  };

  // A new reply leaves previous pages valid. A change before the live
  // tail gets its own revision even if the number of rows did not change.
  const load = async (cursor: HistoryCursor, signal: AbortSignal, replace: boolean) => {
    const view = live();
    const index = liveIndex(id);
    if (!view?.loaded || !index?.owner) return false;
    const { epoch, earlier, start } = view;
    const { owner } = index;
    const run = historyRun(id);
    const cache = asset<Slice>(id, owner, "history", JSON.stringify([run, earlier, start, cursor]));
    const saved = await cache.read();
    const applicable = () => !signal.aborted && liveIndex(id) === index && index.owner === owner &&
      live()?.epoch === epoch && live().earlier === earlier && live().start === start && live().loaded &&
      historyRun(id) === run;
    if (!applicable()) return false;
    const hit = saved?.meta;
    const page = hit && valid(hit, cursor) ? hit : await query(id, { kind: "history", cursor }, "history", signal);
    if (!applicable() || !valid(page, cursor) || page.len <= start) return false;
    // A query can overtake a rewind on the live stream. Only the rows we
    // import must be covered. Streaming can advance the page's overall
    // version, and a cut can leave it below the issued cursor.
    const older = page.items.filter((row) => row.ord < start);
    if (!older.length || older.some((row) => row.seq > index.seq)) return false;
    const rows = older.map((row) => ({ ...row, fresh: false }));
    const bytes = rows.reduce((n, row) => n + itemSize(row), 0);
    if (page !== hit && page.len === recent() + live().items.length && page.through === index.seq && bytes <= LIMIT) {
      void cache.write(page);
    }
    const chunks = join(replace ? [] : retained() ?? [], { rows, bytes, cursor }, cursor);
    return (keep?: number) => {
      if (!applicable()) return;
      // Never evict the row being read to fill a short screen automatically.
      if (keep !== undefined && keep < chunks[0].rows[0].ord) return "limit";
      setPast({ chunks, epoch });
    };
  };

  // Approximate a screen before mounting Markdown. The step index rounds
  // that estimate to a turn or a page boundary within a long turn.
  const before = (end: number, limit: number) => {
    const first = Math.max(start(), end - limit);
    const sizes = current()?.index.sizes;
    let bytes = 0;
    for (let i = end - 1; i >= first; i--) {
      bytes += sizes?.[i - start()] ?? 0;
      if (bytes >= 32 << 10) return Math.min(end - 1, i + 1);
    }
    return first;
  };
  const boundary = (first: number, at: number, next?: number) =>
    current()?.index.steps.boundary(first, at, next) ?? next ?? first;
  const page = (from: number, to: number) => {
    const view = current();
    return untrack(() => view?.index.steps.page(view.data.items, from, to) ?? { items: [], parts: new Map() });
  };
  // Use the resident item for its nested work. Controls also carry cards
  // that started before the oldest resident row, even on a cold open.
  const activeAgents = () => {
    const agents = current()?.index.steps.agents ?? [];
    return outside().concat(agents.map(item));
  };
  const prompts = promptPositions(id);
  const toolActivity = (from?: number) =>
    current()?.index.steps.toolActivity(turns().at(-1) ?? start(), item, from);
  const children = () => {
    const view = current();
    return view?.index.steps.inside(view.data.items, view.index.ords);
  };
  const turnEnd = (ord: number) => turns()[lowerBound(turns(), ord + 1)] ?? start() + items().length;
  const answer = (ord: number) => current()?.index.steps.preview(items(), ord + 1, turnEnd(ord)) ?? "";
  const facts = (ord: number) => {
    const prompt = item(turns()[lowerBound(turns(), ord + 1) - 1])?.body;
    if (prompt?.kind !== "user" || !prompt.stats) return;
    const stats = current()?.index.steps.lastAnswer(turnEnd(ord)) === ord ? prompt.stats : undefined;
    const context = prompt.stats.contexts?.[ord];
    return stats || context ? { stats, context } : undefined;
  };
  return { start, end, items, item, turns, position, load, latest, reachesLive, before, boundary, page, pageAt, children,
    answer, facts, toolActivity, prompts, activeAgents };
}
