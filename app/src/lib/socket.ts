// The native shell owns the socket. Hub control uses text, Noise uses
// binary packets. The development client connects from the browser.

import { toBase64, utf8 } from "./bytes";
import { android, inTauri } from "./device";

export interface Socket<Frame = string> {
  send(frame: Frame, block?: Uint8Array): void;
  /** Local writes still pending. Small controls never wait on this. */
  drain?(transfer?: boolean): Promise<void> | undefined;
  close(): void;
}

// A dedicated data socket can buffer a few parts. On a live socket keep
// the queue small so a control frame never has to wait behind a file.
const lowWater = (transfer?: boolean) => transfer ? 128 << 10 : 12 << 10;

export interface SocketEvents {
  /** Cancels a pending connection, including the native dial. */
  signal?: AbortSignal;
  /** A daemon can append the compressed body to a chunk header. */
  onText(text: string, block?: Uint8Array): void;
  onProgress?(): void;
  /** Called once, when the connection ends for any reason but `close()`. */
  onClose(): void;
}

export type Transport = Socket<string | Uint8Array<ArrayBuffer>>;
interface TransportEvents extends SocketEvents {
  onBinary?(bytes: Uint8Array): void;
}

/** Resolves once the connection is open; rejects when it cannot be opened. */
export function openSocket(url: string, events: TransportEvents, relayKey?: string): Promise<Transport> {
  if (events.signal?.aborted) return Promise.reject(new Error("cancelled"));
  return inTauri ? openTauriSocket(url, events, relayKey) : openBrowserSocket(url, events, relayKey);
}

function openBrowserSocket(url: string, events: TransportEvents, relayKey?: string): Promise<Transport> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, relayKey ? ["weft", relayKey] : []);
    ws.binaryType = "arraybuffer";
    const abort = () => ws.close();
    events.signal?.addEventListener("abort", abort, { once: true });
    let open = false;
    ws.onopen = () => {
      open = true;
      resolve({
        send: (frame) => ws.send(frame),
        drain: (transfer) => ws.readyState === WebSocket.OPEN && ws.bufferedAmount > lowWater(transfer)
          ? new Promise<void>((done) => window.setTimeout(done, transfer ? 4 : 12)) : undefined,
        close: () => {
          events.signal?.removeEventListener("abort", abort);
          ws.onclose = null;
          ws.onmessage = null;
          ws.close();
        },
      });
    };
    ws.onmessage = (event) => {
      if (typeof event.data === "string") events.onText(event.data);
      else if (event.data instanceof ArrayBuffer) events.onBinary?.(new Uint8Array(event.data));
    };
    ws.onclose = () => {
      events.signal?.removeEventListener("abort", abort);
      if (open) events.onClose();
      else reject(new Error("cannot connect"));
    };
  });
}

async function openTauriSocket(url: string, events: TransportEvents, relayKey?: string): Promise<Transport> {
  const { Channel, invoke } = await import("@tauri-apps/api/core");
  if (events.signal?.aborted) throw new Error("cancelled");
  return new Promise((resolve, reject) => {
    let id: number | undefined;
    let ended = false;
    const abort = () => end(true);
    const end = (notify: boolean) => {
      if (ended) return;
      ended = true;
      events.signal?.removeEventListener("abort", abort);
      registered.then((id) => invoke("socket_close", { id })).catch(() => {});
      if (id === undefined) reject(new Error("cannot connect"));
      else if (notify) events.onClose();
    };
    // Native invocations can complete out of order. Submit one packet
    // at a time to preserve Noise nonce order, including large uploads.
    let sent = Promise.resolve();
    // More than all concurrent upload windows. A stuck writer must not
    // collect an unlimited chain of closures, even for tiny heartbeats.
    const budget = relayKey ? 2 << 20 : 8 << 20;
    let queued = 0;
    const channel = new Channel<number | string | ArrayBuffer | true | null>((data) => {
      if (ended) return;
      if (data === null) return end(true);
      if (data === true) {
        invoke("socket_drained", { id }).catch(abort);
        return;
      }
      if (typeof data === "string") return events.onText(data);
      if (typeof data !== "number") return events.onBinary?.(new Uint8Array(data));
      id = data;
      const headers = { "x-weft-id": String(id) };
      resolve({
        drain: (transfer) => !ended && queued > lowWater(transfer) ? sent : undefined,
        send(frame) {
          if (ended) return;
          const bytes = typeof frame === "string" ? utf8.encode(frame) : frame;
          const charge = Math.max(256, bytes.byteLength);
          queued += charge;
          if (queued > budget) return abort();
          sent = sent.then(() => {
            if (ended) return;
            return invoke<void>("socket_write", android ? { base64: toBase64(bytes) } : bytes, { headers });
          }).then(() => { queued -= charge; }, abort);
        },
        close: () => end(false),
      });
    });
    // Registration completes before the native dial. The ordered channel
    // announces the same ID again only when the connection is writable.
    const registered = invoke<number>("socket_run", { url, key: relayKey, events: channel });
    events.signal?.addEventListener("abort", abort, { once: true });
    registered.catch(abort);
  });
}
