// A value fetched on request, with what the screen needs to show the wait.

import { createEffect, createSignal, onCleanup, untrack, type Accessor } from "solid-js";

export interface Load<T> {
  data: Accessor<T | undefined>;
  /** Why the last fetch failed; empty when it did not. */
  problem: Accessor<string>;
  busy: Accessor<boolean>;
  /** Fetches again. An older fetch still under way is ignored. */
  reload: () => void;
  cancel: () => void;
}

export function createLoad<T>(
  fetch: (refresh: boolean, signal: AbortSignal) => Promise<T>,
  options?: { clearOnError?: boolean; initial?: T; active?: Accessor<boolean> },
): Load<T> & { replace: (value: T) => void } {
  const [data, setData] = createSignal<T | undefined>(() => options?.initial);
  const [problem, setProblem] = createSignal("");
  const [loading, setBusy] = createSignal(false);
  const busy = () => (!options?.active || options.active()) && loading();
  let current: AbortController | undefined;
  onCleanup(() => current?.abort());
  const cancel = () => {
    current?.abort();
    setBusy(false);
  };
  let needed = options?.initial === undefined;
  const reload = () => {
    needed = true;
    const refresh = !!current;
    current?.abort();
    const { signal } = current = new AbortController();
    setBusy(true);
    setProblem("");
    // The caller chooses what triggers a reload. Capture request fields once.
    untrack(() => fetch(refresh, signal))
      .then((value) => {
        if (signal.aborted) return;
        needed = false;
        setBusy(false);
        setData(() => value);
      })
      .catch((error: Error) => {
        if (signal.aborted) return;
        setBusy(false);
        if (options?.clearOnError) setData(undefined);
        setProblem(error.message);
      });
  };
  // Immutable viewer tabs keep completed reads and release in-flight
  // requests immediately, freeing the daemon's limited bulk slots.
  if (options?.active) createEffect(options.active, (active) => {
    if (!active) return;
    if (needed) reload();
    return () => current?.abort();
  });
  const replace = (value: T) => {
    needed = false;
    current?.abort();
    setData(() => value);
    setProblem("");
    setBusy(false);
  };
  return { data, problem, busy, reload, cancel, replace };
}

/** Coalesce readers and cancel the underlying request when the last reader
 * leaves. Allow a prefetch to hand off to the opening view in the same tick. */
export class SharedRead<T> {
  private readonly controller = new AbortController();
  private readonly request: Promise<T>;
  private readers = 0;

  constructor(fetch: (signal: AbortSignal) => Promise<T>, release: () => void) {
    this.request = fetch(this.controller.signal).finally(release);
  }

  get aborted() { return this.controller.signal.aborted; }
  abort() { this.controller.abort(); }

  async follow(signal?: AbortSignal): Promise<T> {
    this.readers++;
    const leave = () => {
      if (!--this.readers) queueMicrotask(() => { if (!this.readers) this.abort(); });
    };
    if (signal?.aborted) leave();
    else signal?.addEventListener("abort", leave);
    try {
      return await this.request;
    } finally {
      signal?.removeEventListener("abort", leave);
    }
  }
}
