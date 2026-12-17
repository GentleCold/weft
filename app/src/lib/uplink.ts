// Serialize each producer. Keep room for control traffic between parts
// and never enqueue more writes than the daemon can accept.
import { UPLOAD_PART, UPLOAD_WINDOW } from "../proto";

type Source = Blob | Uint8Array;
type Write = (offset: number, data: Uint8Array, end: number) => Promise<void>;

const MIN = 2 << 10;
const BUDGET = 256 << 10;
const LIVE_WINDOW = 8;
const START = 32 << 10;
const CEILING = UPLOAD_WINDOW * UPLOAD_PART;
// A router can hold bytes the local socket has already handed off.
// On the live connection bound the largest burst that can precede Stop.
const LIVE_PART = 8 << 10;
// Answers share the socket with Stop. Eight 4 KiB parts sustain 64 KiB/s
// at 500 ms RTT while limiting the burst behind a slow socket.
const SHORT_PART = 4 << 10;

// All machines in this window can share a single mobile uplink. Leave
// room for a follow-up answer or Stop, even behind a router's FIFO.
let lastInput = -Infinity;
export function prioritizeInput() {
  lastInput = performance.now();
}

// A caller can leave a shared dial or write queue immediately. The underlying
// operation still owns its place until it settles or the connection closes.
export function waitForTransfer<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    work.then(resolve, reject).then(() => signal.removeEventListener("abort", cancel));
    if (signal.aborted) cancel();
  });
}

export class Uplink {
  private next = Promise.resolve();
  private size = MIN;
  private baseline = Infinity;
  private budget = START;
  private last = 0;

  constructor(
    private drain?: () => Promise<void> | undefined,
    private mode: "bulk" | "shared" | "background" | "interactive" | "command" = "bulk",
  ) {}

  send(source: Source, write: Write, signal?: AbortSignal) {
    const done = this.next.then(() => this.pump(source, write, signal));
    this.next = done.catch(() => {});
    return waitForTransfer(done, signal);
  }

  private async pump(source: Source, write: Write, signal?: AbortSignal) {
    const length = source instanceof Blob ? source.size : source.length;
    const background = this.mode === "background";
    const window = background ? UPLOAD_WINDOW : LIVE_WINDOW;
    const active = new Set<Promise<void>>();
    if (performance.now() - this.last > 20_000) {
      this.baseline = Infinity;
      this.budget = START;
      this.size = MIN;
    }
    if (background) this.size = Math.max(this.size, SHORT_PART);
    // One file read per slab, independent of the negotiated packet size.
    // Reads stay behind backpressure and subarrays keep the slab alive
    // only until their writes have drained.
    let slab: Uint8Array | undefined;
    let base = 0;
    let offset = 0;
    let pending = 0;
    let failure: { error: unknown } | undefined;
    let previous = 0;
    let ceiling = this.budget;
    let sent = 0, received = 0, total = 0, count = 0;
    const credit = (started: number, bytes: number) => {
      const now = performance.now();
      const elapsed = now - started;
      const gap = now - this.last;
      const spacing = started - previous;
      this.last = now;
      this.baseline = Math.min(this.baseline, elapsed);
      const first = !previous;
      previous = started;
      // A whole window can pause until the first receipt crosses a slow
      // link. The resulting gap between sends says little about bandwidth.
      if (background) {
        ceiling += Math.max(8192, bytes);
        if (first) return;
        // Ignore the idle time between windows on a high-delay link.
        if (spacing > Math.max(30, this.baseline * 0.4) && gap < spacing + 30) return;
        received += gap;
        total += bytes;
        if (++count < 4 && received < 200) return;
        const rate = total / Math.max(1, received);
        const target = rate * (this.baseline * 1.2 + 24);
        const congested = elapsed > this.baseline * 1.2 + 60;
        const next = congested ? Math.min(this.budget, target) : Math.max(this.budget, target);
        this.budget = Math.round(Math.max(16 << 10, Math.min(CEILING, this.budget * 4, next)));
        this.size = Math.max(MIN, Math.min(UPLOAD_PART, Math.ceil(this.budget / 5)));
        received = total = count = 0;
        return;
      }
      if (first || spacing > 160 && gap < spacing * 2) return;
      sent += spacing;
      received += gap;
      total += bytes;
      const time = Math.max(sent, received, 1);
      if (++count < 6 && time < 850) return;
      const target = Math.min(150, Math.max(45, this.baseline / (LIVE_WINDOW - 1) + 15));
      const estimate = total * target / time;
      if (estimate > this.size || elapsed > this.baseline + 340) {
        this.size = Math.round(Math.max(MIN, Math.min(UPLOAD_PART, this.size * 2.5, (this.size + 2 * estimate) / 3)));
      }
      sent = received = total = count = 0;
    };
    try {
      do {
        // Bound bytes as well as packet count. A network can slow down
        // between two receipts, before the bandwidth estimate changes.
        let end = offset;
        while (!failure) {
          signal?.throwIfAborted();
          const recent = performance.now() - lastInput < Math.min(1000, Math.max(250, this.baseline * 2));
          const quiet = background && recent;
          const shared = this.mode === "shared" && recent;
          // Keep the propagation pipe moving during interaction. A fixed
          // tiny window makes every part pay a full satellite round trip.
          const limit = quiet ? Math.max(8 << 10, Math.min(96 << 10, Math.floor(this.budget * 0.9))) : this.budget;
          const room = (background ? Math.min(ceiling, limit) : shared ? 48 << 10 : BUDGET) - pending;
          const minimum = background ? Math.min(this.size, limit / 4) * 0.5 : MIN;
          if (active.size === window || room < Math.min(minimum, length - offset)) {
            await Promise.race(active);
            continue;
          }
          const writing = active.size && this.drain?.();
          if (writing) {
            await writing;
            continue;
          }
          const cap = this.mode === "interactive" ? SHORT_PART :
            shared || this.mode === "command" ? LIVE_PART : UPLOAD_PART;
          end = Math.min(length, offset + Math.min(this.size, cap, room));
          break;
        }
        if (failure) break;
        let bytes: Uint8Array;
        if (source instanceof Blob) {
          if (!slab || offset >= base + slab.length) {
            base = offset;
            const until = Math.min(length, base + (512 << 10));
            slab = new Uint8Array(await source.slice(base, until).arrayBuffer());
            if (slab.length !== until - base) throw new Error("incomplete file");
          }
          end = Math.min(end, base + slab.length);
          bytes = slab.subarray(offset - base, end - base);
        } else bytes = source.subarray(offset, end);
        if (failure) break;
        signal?.throwIfAborted();
        const size = end - offset;
        const started = performance.now();
        pending += size;
        const task = write(offset, bytes, end).then(() => credit(started, size))
          .catch((error) => { failure ??= { error }; }).finally(() => {
            pending -= size;
            active.delete(task);
          });
        active.add(task);
        offset = end;
      } while (offset < length);
    } finally {
      await Promise.all(active);
    }
    if (failure) throw failure.error;
  }
}
