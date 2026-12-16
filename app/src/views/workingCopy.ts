import { createEffect, onSettled, untrack } from "solid-js";

import type { Load } from "../lib/load";
import { content, reachable } from "../state/sessions";

export function useWorkingCopy(
  sessionId: string, load: Load<unknown>, options: { active?: () => boolean; history?: boolean; key?: () => string | number } = {},
): void {
  const active = options.active ?? (() => true);
  let timer: number | undefined;
  let pending = false;
  const refresh = () => {
    window.clearTimeout(timer);
    timer = undefined;
    if (document.hidden || !untrack(active)) return;
    pending = untrack(load.busy);
    if (!pending) load.reload();
  };
  onSettled(() => {
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  });
  createEffect(load.busy, (busy) => {
    if (!busy && pending) {
      pending = false;
      const next = window.setTimeout(refresh, 0);
      return () => window.clearTimeout(next);
    }
  });
  createEffect(() => active() && [reachable(sessionId), content.views[sessionId]?.state, options.key?.()], (state) => {
    if (state) refresh();
    else {
      pending = false;
      load.cancel();
    }
  });
  if (options.history) return;
  createEffect(() => {
    const session = content.views[sessionId];
    return active() && session?.state === "running" && session.rev;
  }, (revision) => {
    if (revision && timer === undefined) timer = window.setTimeout(refresh, 2000);
  });
}
