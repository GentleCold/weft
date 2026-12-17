// Untrusted Markdown is expensive to parse as a whole. At most two large
// answers can be in the lexer, even across multiple panes. Never keep a
// worker alive on behalf of a view the reader has left.
const waiting = new Set<() => void>();
let running = 0;

export function parseProse(text: string, done: (sections?: string[]) => void) {
  let worker: Worker | undefined;
  let timer = 0;
  let stopped = false;
  const stop = () => {
    stopped = true;
    waiting.delete(start);
    if (!worker) return;
    clearTimeout(timer);
    worker.terminate();
    worker = undefined;
    running--;
    waiting.values().next().value?.();
  };
  const finish = (sections?: string[]) => {
    if (stopped) return;
    stop();
    done(sections);
  };
  const start = () => {
    waiting.delete(start);
    try {
      worker = new Worker(new URL("./proseWorker.ts", import.meta.url), { type: "module" });
      running++;
      timer = window.setTimeout(finish, 15_000);
      worker.onmessage = ({ data }: MessageEvent<string[]>) => finish(data);
      worker.onerror = worker.onmessageerror = () => finish();
      worker.postMessage(text);
    } catch {
      queueMicrotask(() => finish());
    }
  };
  if (running < 2) start();
  else waiting.add(start);
  return stop;
}
