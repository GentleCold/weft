// A connection to a hub or a daemon that keeps itself alive: it says hello,
// reconnects with backoff, and notices a dead peer by pinging. Both peers
// speak the same envelope (welcome / rejected / pong), so one link serves both.
// The pings also say how long the peer takes to answer.

import { EXPORT_HUB_PROTOCOL, PROTOCOL_VERSION, type Release } from "../proto";
import { openControl } from "./cloud";
import type { Socket, SocketEvents } from "./socket";
import { HUB_NODE, type Meeting, openTunnel } from "./tunnel";

export type LinkStatus = "connecting" | "online" | "offline" | "rejected";

/** What comes with a status. */
export interface LinkNote {
  /** With "rejected": why. */
  reason?: string;
  /** With "rejected" by a hub: the release it names, when it names one. */
  release?: Release | null;
  /** With "online": the peer's version. */
  version?: string;
}

export interface LinkOptions<In> {
  /** Where the peer listens in the relay. Its secret is the token, which
   *  is also sent in the first frame. */
  meeting: Meeting;
  controlKey?: string;
  /** Every message except the envelope ones. */
  onMessage(message: In): void;
  onStatus(status: LinkStatus, note: LinkNote): void;
  /** How long the peer took to answer a ping, in ms: there and back. */
  onDelay?(ms: number): void;
}

export interface Link<Out> {
  /** False when the link is not online; the message is dropped. */
  send(message: Out): boolean;
  close(): void;
}

const PING_EVERY = 15_000;
/** The peer answers every ping, so this much silence means it is gone. */
const SILENCE_LIMIT = 40_000;
/** How long a peer gets to answer after the app comes back to the front. */
const WAKE_LIMIT = 4_000;
const RETRY_MIN = 500;
const RETRY_MAX = 10_000;

export function createLink<In extends { type: string }, Out>(options: LinkOptions<In>): Link<Out> {
  let socket: Socket | undefined;
  let online = false;
  let closed = false;
  // Bumped on every connect and drop, so callbacks of an old socket are ignored.
  let generation = 0;
  let retry = RETRY_MIN;
  let retryTimer: number | undefined;
  let heard = 0;
  let deadline: number | undefined;
  /** When the ping that awaits its answer was sent; 0 when none does. */
  let pinged = 0;

  const connect = async () => {
    const mine = ++generation;
    window.clearTimeout(retryTimer);
    window.clearTimeout(deadline);
    deadline = window.setTimeout(() => { if (mine === generation && !online) lost(); }, 25000);
    options.onStatus("connecting", {});
    try {
      const events: SocketEvents = {
        onText: (text) => mine === generation && receive(text),
        onClose: () => mine === generation && lost(),
      };
      const opened = await (options.controlKey
        ? openControl(options.meeting.url, options.controlKey, events)
        : openTunnel(options.meeting, events));
      if (mine !== generation) return opened.close();
      socket = opened;
      heard = Date.now();
      const localHub = !options.controlKey && options.meeting.node === HUB_NODE;
      const protocol = localHub ? EXPORT_HUB_PROTOCOL : PROTOCOL_VERSION;
      socket.send(JSON.stringify({ type: "hello", protocol, token: options.meeting.secret }));
    } catch {
      if (mine === generation) lost();
    }
  };

  const receive = (text: string) => {
    heard = Date.now();
    let message: { type: string; reason?: string; release?: Release | null; version?: string };
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    switch (message.type) {
      case "welcome":
        window.clearTimeout(deadline);
        online = true;
        retry = RETRY_MIN;
        options.onStatus("online", { version: message.version });
        // The first measure of the way there and back, without waiting a beat.
        ping();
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
        options.onMessage(message as In);
    }
  };

  /** Drops the connection, if any, and schedules the next attempt. */
  const lost = () => {
    generation++;
    window.clearTimeout(deadline);
    socket?.close();
    socket = undefined;
    online = false;
    pinged = 0;
    if (closed) return;
    options.onStatus("offline", {});
    retryTimer = window.setTimeout(connect, retry);
    retry = Math.min(retry * 2, RETRY_MAX);
  };

  const ping = () => {
    pinged = performance.now();
    socket?.send('{"type":"ping"}');
  };

  const keepalive = window.setInterval(() => {
    if (!online) return;
    if (Date.now() - heard > SILENCE_LIMIT) lost();
    else ping();
  }, PING_EVERY);

  // Timers stop while a phone app is in the background, so the connection
  // may be long dead when the app returns. Check at once instead of waiting.
  const wake = () => {
    if (closed || document.visibilityState !== "visible") return;
    if (!online) {
      retry = RETRY_MIN;
      if (!socket) connect();
      return;
    }
    const asked = Date.now();
    ping();
    window.setTimeout(() => online && heard < asked && lost(), WAKE_LIMIT);
  };
  document.addEventListener("visibilitychange", wake);
  window.addEventListener("online", wake);

  const close = () => {
    closed = true;
    generation++;
    window.clearTimeout(retryTimer);
    window.clearTimeout(deadline);
    window.clearInterval(keepalive);
    document.removeEventListener("visibilitychange", wake);
    window.removeEventListener("online", wake);
    socket?.close();
    socket = undefined;
    online = false;
  };

  connect();
  return {
    send: (message) => {
      if (!online || !socket) return false;
      socket.send(JSON.stringify(message));
      return true;
    },
    close,
  };
}
