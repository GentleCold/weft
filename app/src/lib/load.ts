// A value fetched on request, with what the screen needs to show the wait.

import { createSignal, type Accessor } from "solid-js";

export interface Load<T> {
  data: Accessor<T | undefined>;
  /** Why the last fetch failed; empty when it did not. */
  problem: Accessor<string>;
  busy: Accessor<boolean>;
  /** Fetches again. An older fetch still under way is ignored. */
  reload: () => void;
}

export function createLoad<T>(fetch: () => Promise<T>, options?: { clearOnError?: boolean }): Load<T> {
  const [data, setData] = createSignal<T>();
  const [problem, setProblem] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  let latest = 0;
  const reload = () => {
    const run = ++latest;
    setBusy(true);
    setProblem("");
    fetch()
      .then((value) => run === latest && setData(() => value))
      .catch((error: Error) => {
        if (run !== latest) return;
        if (options?.clearOnError) setData(undefined);
        setProblem(error.message);
      })
      .finally(() => run === latest && setBusy(false));
  };
  return { data, problem, busy, reload };
}
