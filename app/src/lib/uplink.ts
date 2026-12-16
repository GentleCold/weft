// Four complete, acknowledged writes can be in flight on a tunnel. Between
// them a Stop, answer or heartbeat can always travel as its own Noise frame.
// Serialize file reads per machine. Archives yield to other work every MiB.
import { toBase64 } from "./bytes";

type Source = Blob | Uint8Array;
type Write = (offset: number, data: string, end: number) => Promise<void>;

export class Uplink {
  private next = Promise.resolve();
  private size = 2 << 10;
  private baseline = Infinity;

  send(source: Source, write: Write) {
    const done = this.next.then(() => this.pump(source, write));
    this.next = done.catch(() => {});
    return done;
  }

  private async pump(source: Source, write: Write) {
    const length = source instanceof Blob ? source.size : source.length;
    const active = new Set<Promise<void>>();
    let offset = 0;
    let failure: unknown;
    let total = 0;
    let count = 0;
    try {
      do {
        if (active.size === 4) await Promise.race(active);
        if (failure) break;
        const end = Math.min(length, offset + this.size);
        const bytes = source instanceof Blob ? new Uint8Array(await source.slice(offset, end).arrayBuffer())
          : source.subarray(offset, end);
        if (failure) break;
        if (bytes.length !== end - offset) throw new Error("incomplete file");
        const started = performance.now();
        const task = write(offset, toBase64(bytes), end).then(() => {
          // Measure latency above a small transfer's round trip. Grouped
          // acknowledgements must not be mistaken for bandwidth spikes.
          const elapsed = Math.max(1, performance.now() - started);
          this.baseline = Math.min(this.baseline, elapsed);
          total += elapsed;
          if (++count === 4) {
            const factor = Math.max(0.5, Math.min(1.5, (this.baseline + 210) / (total / count)));
            this.size = Math.round(Math.max(2048, Math.min(48 << 10, this.size * factor)));
            total = count = 0;
          }
        }).catch((error) => { failure ??= error; }).finally(() => active.delete(task));
        active.add(task);
        offset = end;
      } while (offset < length);
    } finally {
      await Promise.all(active);
    }
    if (failure) throw failure;
  }
}
