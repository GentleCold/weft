// Panels share chat's live rows. Read only matching older records and
// release the panel's index when it closes. Advancing the live cursor
// without changing those older records requires no new requests.
import { createEffect, createMemo, createSignal, untrack } from "solid-js";

import { asset } from "../lib/cache";
import { itemSize } from "../lib/history";
import type { HistorySection, Item, Reply } from "../proto";
import { reading } from "./reading";
import { content, historyRun, liveIndex, query, reachable, type SessionView } from "./sessions";

type Related = Extract<Reply, { kind: "related" }>;
type Batch = { items: Item[]; next?: number; turn?: string };
const empty: Batch = { items: [] };

function version(view: SessionView, section: HistorySection) {
  return section === "edits" ? Math.max(view.editsAt ?? 0, view.positionsAt ?? 0) : view.earlier;
}

// A navigation through many threads should never start reading entire
// archives. Offer the next batch explicitly for unusually large panels.
async function batch(id: string, section: HistorySection, signal: AbortSignal,
  progress?: (data: Batch) => void, prior = empty): Promise<Batch> {
  const index = liveIndex(id);
  const view = content.views[id];
  if (!view?.start || !index?.owner) return empty;
  const { epoch, start } = view;
  const earlier = version(view, section);
  const runId = historyRun(id);
  const { owner } = index;
  const current = () => !signal.aborted && liveIndex(id) === index && index.owner === owner &&
    content.views[id]?.epoch === epoch && version(view, section) === earlier &&
    view.start === start && historyRun(id) === runId;
  const batches = prior.items.length ? [prior.items] : [];
  const saved = section === "edits" && !prior.items.length ? reading(id) : undefined;
  const restore = saved?.anchor?.file && saved.anchor.id === saved.edits?.turn ? saved.edits : undefined;
  let before = prior.next ?? start;
  let total = 0;
  let bytes = 0;
  let turn = prior.turn;
  const rows = (next?: number) => ({ items: batches.slice().reverse().flat(), next, turn });
  while (current()) {
    const key = JSON.stringify([runId, earlier, start, section, before]);
    const cache = asset<Related>(id, owner, "related", key);
    const saved = await cache.read();
    if (!current()) return empty;
    const seq = index.seq;
    // Protocol 9 can report an incomplete page. Never treat it as the end of history.
    const cached = saved?.meta.indexing || section === "edits" && !saved?.meta.turn ? undefined : saved?.meta;
    const page = cached ?? await query(id, { kind: "related", section, before }, "related", signal);
    if (!current()) return empty;
    const { items } = page;
    if (page.indexing && !items.length) continue;
    if (section === "edits") {
      // Older daemons return edits across the entire thread.
      if (!page.turn) return empty;
      if (turn && page.turn !== turn) throw Error("edit turn changed");
      turn = page.turn;
    }
    const more = page.more || page.indexing;
    if (more && !items.length) throw Error("empty page");
    let last = -1;
    for (const item of items) {
      if (!Number.isSafeInteger(item.ord) || item.ord <= last || item.ord >= before) throw Error("invalid position");
      last = item.ord;
      bytes += itemSize(item);
    }
    if (!cached && !page.indexing && index.seq === seq) void cache.write(page);
    batches.push(items);
    total += items.length;
    if (!more || section === "prompts" && total >= 10) return rows();
    before = items[0].ord;
    // A returning reader can resume one previously requested batch.
    // Further history remains opt-in even if this turn grew while away.
    if (bytes >= 4 << 20 || total >= 4096 || batches.length >= 12) {
      const result = rows(before);
      return restore && turn === restore.turn && before > restore.first
        ? batch(id, section, signal, progress, result) : result;
    }
    if (section !== "edits" && total === items.length) progress?.(rows(before));
  }
  return empty;
}

export async function earlierFiles(id: string, signal: AbortSignal) {
  return (await batch(id, "files", signal)).items;
}

export function related(id: string, section: HistorySection, active: () => boolean = () => true) {
  const [result, setResult] = createSignal<{ range: string; revision: string; data: Batch }>();
  const [pending, setPending] = createSignal(false);
  const [failed, setFailed] = createSignal(false);
  const [attempt, retry] = createSignal<{ key?: string; next?: number }>();
  const range = createMemo(() => {
    const view = content.views[id];
    if (view?.loaded && view.start) return JSON.stringify([view.epoch, historyRun(id), view.positionsAt, view.start]);
  });
  const revision = createMemo(() => {
    const key = range();
    if (key) return key + ":" + version(content.views[id], section);
  });
  const data = () => {
    const saved = result();
    return saved && saved.revision === revision() ? saved.data : undefined;
  };
  // Updates to older rows can stream while a child works. Keep the last
  // verified summary on screen, but never page from a stale cursor or
  // carry it across a rewind or a replacement of the prefix.
  const visible = () => {
    const saved = result();
    return section === "edits" && saved?.data.turn && saved.range === range() ? saved.data : data();
  };
  const enabled = createMemo(active);
  createEffect(() => {
    const key = revision();
    if (key && enabled()) return { key, range: range()!, online: reachable(id), attempt: attempt() };
  }, (target) => {
    setFailed(false);
    const prior = untrack(data);
    // Replaying the live window can re-enable this effect. Only a click
    // for this revision and cursor should extend a passive edit summary.
    const requested = target?.attempt;
    if (!target || prior && (!prior.next || section === "edits" &&
        (requested?.key !== target.key || requested.next !== prior.next))) {
      setPending(false);
      return;
    }
    setPending(true);
    const cancel = new AbortController();
    const apply = (data: Batch) => {
      if (cancel.signal.aborted) return;
      if (section === "edits" && prior?.next && data.turn && data.items.length) {
        reading(id).edits = { turn: data.turn, first: data.items[0].ord };
      }
      setResult({ range: target.range, revision: target.key, data });
    };
    // Passive summaries leave the link free while choosing a thread.
    const timer = window.setTimeout(() => {
      void batch(id, section, cancel.signal, apply, prior).then(apply, () => {
        if (!cancel.signal.aborted) setFailed(true);
      }).finally(() => { if (!cancel.signal.aborted) setPending(false); });
    }, requested?.key !== target.key && (section === "edits" || section === "prompts") ? 360 : 0);
    return () => { window.clearTimeout(timer); cancel.abort(); };
  });
  return { items: () => visible()?.items ?? empty.items, loaded: () => !!visible(), turn: () => visible()?.turn,
    stale: () => !!visible() && !data(),
    pending, failed, more: () => !!data()?.next && !pending(),
    retry: () => retry({ key: revision(), next: data()?.next }) };
}
