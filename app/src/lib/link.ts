// A connection to a hub or a daemon that keeps itself alive: it says hello,
// reconnects with backoff, and notices a dead peer by pinging. Both peers
// speak the same envelope (welcome / rejected / pong), so one link serves both.

import { PROTOCOL_VERSION } from "../proto";
import { openRoute, type Route } from "./route";
import type { Socket } from "./socket";

export type LinkStatus = "connecting" | "online" | "offline" | "rejected";

/** What comes with a status. */
export interface LinkNote {
  /** With "rejected": why. */
  reason?: string;
  /** With "online": the peer's version. */
  version?: string;
  /** With "online": true when the connection goes through the relay. */
  relayed?: boolean;
  /** With "online", from a hub: the relay it listens in, null for none. */
  relay?: string | null;
}

export interface LinkOptions<In> {
  /** Where the peer is, asked anew before every connection. */
  route(): Route;
  /** The shared secret, sent in the first frame. */
  token: string;
  /** Every message except the envelope ones. */
  onMessage(message: In): void;
  onStatus(status: LinkStatus, note: LinkNote): void;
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
  let relayed = false;

  const connect = async () => {
    const mine = ++generation;
    window.clearTimeout(retryTimer);
    options.onStatus("connecting", {});
    try {
      const opened = await openRoute(options.route(), {
        onText: (text) => mine === generation && receive(text),
        onClose: () => mine === generation && lost(),
      });
      if (mine !== generation) return opened.socket.close();
      socket = opened.socket;
      relayed = opened.relayed;
      heard = Date.now();
      socket.send(JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, token: options.token }));
    } catch {
      if (mine === generation) lost();
    }
  };

  const receive = (text: string) => {
    heard = Date.now();
    let message: { type: string; reason?: string; version?: string; relay?: string | null };
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    switch (message.type) {
      case "welcome":
        online = true;
        retry = RETRY_MIN;
        options.onStatus("online", { version: message.version, relayed, relay: message.relay ?? null });
        break;
      case "rejected":
        // Retrying cannot help: the token or the version is wrong.
        close();
        options.onStatus("rejected", { reason: message.reason });
        break;
      case "pong":
        break;
      default:
        options.onMessage(message as In);
    }
  };

  /** Drops the connection, if any, and schedules the next attempt. */
  const lost = () => {
    generation++;
    socket?.close();
    socket = undefined;
    online = false;
    if (closed) return;
    options.onStatus("offline", {});
    retryTimer = window.setTimeout(connect, retry);
    retry = Math.min(retry * 2, RETRY_MAX);
  };

  const ping = () => socket?.send('{"type":"ping"}');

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
