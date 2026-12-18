// Navigate all personal messages without loading old turns or their attachments.
import { createEffect, createMemo, createSignal } from "solid-js";

import { asset } from "../lib/cache";
import type { Reply } from "../proto";
import { content, historyRun, liveIndex, query, reachable } from "./sessions";

type Page = Extract<Reply, { kind: "prompt_positions" }>;

export function promptPositions(id: string) {
  const [past, setPast] = createSignal<{ revision: string; positions: number[] }>();
  const revision = createMemo(() => {
    const view = content.views[id];
    if (view?.loaded && view.start) {
      return JSON.stringify([liveIndex(id)?.owner, historyRun(id), view.positionsAt, view.start]);
    }
  });
  createEffect(() => {
    const key = revision();
    if (key) return { key, online: reachable(id) };
  }, (target) => {
    const index = liveIndex(id);
    const owner = index?.owner;
    if (!target || !index || !owner || past()?.revision === target.key) return;
    const { key } = target;
    const cancel = new AbortController();
    const current = () => !cancel.signal.aborted && liveIndex(id) === index && index.owner === owner && revision() === key;
    const load = async () => {
      let before = content.views[id].start;
      const pages: number[][] = [];
      while (current()) {
        const cache = asset<Page>(id, owner, "positions", key + "/" + before);
        const hit = (await cache.read())?.meta;
        if (!current() || !hit && !target.online) return;
        const page = hit ?? await query(id, { kind: "prompt_positions", before }, "prompt_positions", cancel.signal);
        if (!current()) return;
        const rows = page.positions;
        if (rows.length > 4096 || page.more && !rows.length || rows.some((n, i) =>
          !Number.isSafeInteger(n) || n < 0 || n >= before || i > 0 && n <= rows[i - 1])) return;
        if (!hit) void cache.write(page);
        pages.push(rows);
        if (!page.more) {
          setPast({ revision: key, positions: pages.reverse().flat() });
          return;
        }
        before = rows[0];
      }
    };
    // A quick switch should never start a background history scan.
    let retries = 0;
    const attempt = () => void load().catch(() => {
      if (current() && retries < 3) timer = window.setTimeout(attempt, 500 * 3 ** retries++);
    });
    let timer = window.setTimeout(attempt, 140);
    return () => { window.clearTimeout(timer); cancel.abort(); };
  });

  const recent = createMemo(() => {
    void content.views[id]?.rev;
    return liveIndex(id)?.steps.prompts.slice() ?? [];
  }, { equals: (a, b) => a.length === b.length && a.every((n, i) => n === b[i]) });
  return createMemo(() => {
    const saved = past();
    return saved && saved.revision === revision() ? saved.positions.concat(recent()) : recent();
  });
}
