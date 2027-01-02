// A connection to a hub or a daemon that keeps itself alive: it says hello,
// reconnects with backoff, and notices a dead peer by pinging. Both peers
// speak the same envelope (welcome / rejected / pong), so one link serves both.
// The pings also say how long the peer takes to answer.

import { PROTOCOL_VERSION, type HubToClient, type Release, type ThreadRevision } from "../proto";
import { openControl } from "./cloud";
import type { Socket, SocketEvents } from "./socket";
import { type Meeting, openTunnel } from "./tunnel";

export type LinkStatus = "connecting" | "online" | "offline" | "rejected" | "suspended";

/** What comes with a status. */
export type Membership = Pick<Extract<HubToClient, { type: "welcome" }>, "hub_id" | "device_id">;
export interface LinkNote {
  sharing?: boolean;
  membership?: Membership;
  /** With "rejected": why. */
  reason?: string;
  /** With "rejected" by a hub: the release it names, when it names one. */
  release?: Release | null;
  /** With "online": the peer's version. */
  version?: string;
}

export type PreviewRequest = (request_id: string, threads: ThreadRevision[]) => boolean;

export type LinkOptions<In> = (
  | { hub: { url: string; token: string; privateKey: string; version: string; membership?: Membership } }
  | { meeting: Meeting; onTunnel?(preview: PreviewRequest): void }
) & {
  /** Every message except the envelope ones. */
  onMessage(message: In, block?: Uint8Array): void;
  onStatus(status: LinkStatus, note: LinkNote): void;
  /** How long the peer took to answer a ping, in ms: there and back. */
  onDelay?(ms: number): void;
}

export interface Link<Out> {
  drain(transfer?: boolean): Promise<void> | undefined;
  /** False when the link is not online; the message is dropped. */
  send(message: Out, block?: Uint8Array): boolean;
  close(): void;
}

const PING_EVERY = 15_000;
/** A long silence can also mean the WebView slept through its timers. */
const SILENCE_LIMIT = 40_000;
/** How long a peer gets to answer after the app comes back to the front. */
const WAKE_LIMIT = 4_000;
const RETRY_MIN = 500;
const RETRY_MAX = 10_000;

export function createLink<In extends { type: string }, Out>(options: LinkOptions<In>): Link<Out> {
  let socket: Socket | undefined;
  let dialing: AbortController | undefined;
  let online = false;
  let suspended = false;
  let closed = false;
  // Bumped on every connect and drop, so callbacks of an old socket are ignored.
  let generation = 0;
  let retry = RETRY_MIN;
  let retryTimer: number | undefined;
  let heard = 0;
  let deadline: number | undefined;
  let probe: number | undefined;
  let backgroundProbe = false;
  const cancelProbe = () => {
    if (probe === undefined) return;
    window.clearTimeout(probe);
    probe = undefined;
  };
  const activity = () => {
    heard = Date.now();
    cancelProbe();
  };
  /** When the ping that awaits its answer was sent; 0 when none does. */
  let pinged = 0;

  const connect = async () => {
    if (closed || suspended || dialing || socket) return;
    dialing = new AbortController();
    const mine = ++generation;
    window.clearTimeout(retryTimer);
    window.clearTimeout(deadline);
    deadline = window.setTimeout(() => { if (mine === generation && !online) lost(); }, 25000);
    try {
      const events: SocketEvents = {
        signal: dialing.signal,
        onText: (text, block) => mine === generation && receive(text, block),
        onProgress: () => { if (mine === generation) activity(); },
        onClose: () => mine === generation && lost(),
      };
      options.onStatus("connecting", {});
      const opened = await ("hub" in options
        ? openControl(options.hub.url, options.hub.privateKey, events)
        : openTunnel(options.meeting, events));
      if (mine !== generation) return opened.close();
      dialing = undefined;
      socket = opened;
      heard = Date.now();
      const identity = "hub" in options ? { token: options.hub.token, version: options.hub.version }
        : { token: options.meeting.secret };
      socket.send(JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, ...identity }));
      // Noise has authenticated this daemon. Pipeline only the read-only
      // preview behind hello. No application data is accepted before welcome.
      if ("meeting" in options) options.onTunnel?.((request_id, threads) => {
        if (mine !== generation || socket !== opened) return false;
        opened.send(JSON.stringify({ type: "ask", request_id, query: { kind: "previews", threads } }));
        return true;
      });
    } catch {
      if (mine === generation) lost();
    }
  };

  const receive = (text: string, block?: Uint8Array) => {
    activity();
    let message: Partial<Membership> & {
      sharing?: boolean; type: string; reason?: string; release?: Release | null; version?: string;
    };
    try {
      message = JSON.parse(text);
    } catch {
      return lost();
    }
    if (!message || typeof message.type !== "string" || (message.type === "chunk") !== !!block) return lost();
    if (!online && message.type !== "welcome" && message.type !== "rejected") {
      // Only the signed connection's own welcome can admit application frames.
      return lost();
    }
    switch (message.type) {
      case "welcome": {
        if (online) return;
        let membership: Membership | undefined;
        if ("hub" in options) {
          const { hub_id, device_id } = message;
          const known = options.hub.membership;
          if (!hub_id || !device_id || !/^[a-f0-9]{64}$/.test(hub_id) || !/^[a-f0-9]{32}$/.test(device_id) ||
              (known && (known.hub_id !== hub_id || known.device_id !== device_id))) {
            close();
            options.onStatus("rejected", { reason: "check device and protocol" });
            return;
          }
          membership = options.hub.membership = { hub_id, device_id };
        }
        window.clearTimeout(deadline);
        online = true;
        retry = RETRY_MIN;
        // Measure the connection before subscriptions can queue history.
        const current = generation;
        ping();
        if (current !== generation) return;
        options.onStatus("online", { version: message.version, membership, sharing: message.sharing === true });
        break;
      }
      case "suspended":
        // A fifth window displaced us. Rejoining on a timer would keep
        // every other window reconnecting and rebuilding its tunnels.
        if ("hub" in options) {
          suspended = true;
          lost();
          window.addEventListener("focus", resume);
          window.addEventListener("pointerdown", resume, true);
          window.addEventListener("keydown", resume, true);
        }
        break;
      case "rejected":
        // Retrying cannot help: the token or the version is wrong.
        close();
        options.onStatus("rejected", { reason: message.reason, release: message.release });
        break;
      case "pong":
        if (pinged) options.onDelay?.(Math.round(performance.now() - pinged));
        pinged = 0;
        break;
      default:
        options.onMessage(message as In, block);
    }
  };

  const disconnect = () => {
    generation++;
    cancelProbe();
    window.clearTimeout(deadline);
    dialing?.abort();
    dialing = undefined;
    socket?.close();
    socket = undefined;
    online = false;
    pinged = 0;
  };

  /** Drops the connection, if any, and schedules the next attempt. */
  const lost = () => {
    const waking = probe !== undefined && document.visibilityState === "visible";
    disconnect();
    if (closed) return;
    if (suspended) return options.onStatus("suspended", {});
    options.onStatus("offline", {});
    if (closed) return;
    retryTimer = window.setTimeout(connect, waking ? 0 : retry);
    if (!waking) retry = Math.min(retry * 2, RETRY_MAX);
  };

  const ping = () => {
    pinged = performance.now();
    socket?.send('{"type":"ping"}');
  };

  // The overdue interval can run before visibilitychange, or between a
  // wake ping and its reply. Give both paths one shared response window.
  const check = (canDefer = true) => {
    const hidden = document.visibilityState === "hidden";
    if (probe !== undefined) {
      if (!backgroundProbe || hidden) return;
      cancelProbe();
    }
    backgroundProbe = hidden;
    const started = Date.now();
    probe = window.setTimeout(() => {
      if (hidden && document.visibilityState === "visible") {
        // The timeout can run before visibilitychange delivers the wake.
        check();
      } else if (canDefer && Date.now() - started > WAKE_LIMIT * 2) {
        // Let queued IPC drain once even if the OS keeps throttling timers.
        probe = undefined;
        check(false);
      } else lost();
    }, WAKE_LIMIT);
    ping();
  };
  const keepalive = window.setInterval(() => {
    if (!online || probe !== undefined) return;
    if (Date.now() - heard > SILENCE_LIMIT) check();
    else ping();
  }, PING_EVERY);

  // Timers stop while a phone app is in the background, so the connection
  // may be long dead when the app returns. Check at once instead of waiting.
  const release = () => {
    suspended = false;
    window.removeEventListener("focus", resume);
    window.removeEventListener("pointerdown", resume, true);
    window.removeEventListener("keydown", resume, true);
  };
  const resume = () => {
    if (!suspended || document.visibilityState !== "visible") return;
    release();
    connect();
  };
  const wake = (event: Event) => {
    if (closed) return;
    if (document.visibilityState !== "visible") {
      cancelProbe();
      return;
    }
    if (suspended) {
      if (event.type === "visibilitychange") resume();
      return;
    }
    if (!online) {
      retry = RETRY_MIN;
      connect();
      return;
    }
    if (event.type !== "focus" || Date.now() - heard >= PING_EVERY) check();
  };
  const show = (event: PageTransitionEvent) => { if (event.persisted) wake(event); };
  document.addEventListener("visibilitychange", wake);
  window.addEventListener("pageshow", show);
  window.addEventListener("focus", wake);
  window.addEventListener("online", wake);

  const close = () => {
    closed = true;
    release();
    disconnect();
    window.clearTimeout(retryTimer);
    window.clearInterval(keepalive);
    document.removeEventListener("visibilitychange", wake);
    window.removeEventListener("pageshow", show);
    window.removeEventListener("focus", wake);
    window.removeEventListener("online", wake);
  };

  connect();
  return {
    drain: (transfer) => socket?.drain?.(transfer),
    send: (message, block) => {
      if (!online || !socket) return false;
      const current = socket;
      current.send(JSON.stringify(message), block);
      // A saturated native writer can synchronously close this socket.
      // Never resurrect its subscription after onStatus cleared the stream.
      return online && socket === current;
    },
    close,
  };
}
