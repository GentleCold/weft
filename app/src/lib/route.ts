// How this device reaches a hub or a machine: at its own address when that
// answers, else through the relay.

import { openSocket, type Socket, type SocketEvents } from "./socket";
import { type Meeting, openTunnel } from "./tunnel";

/** Where a hub or a machine may be reached. At least one is set. */
export interface Route {
  /** Its own address, when one is known: `ws://host:port/ws`. */
  direct?: string;
  /** The relay it listens in, when there is one. */
  relay?: Meeting;
}

export interface Opened {
  socket: Socket;
  /** True when the connection goes through the relay. */
  relayed: boolean;
}

/** How long the direct way gets before the relay is tried beside it. */
const HEAD_START = 600;
/** Neither way answered in this time: it cannot be reached now. */
const LIMIT = 12_000;

/** Says the same of two routes that lead to the same place the same way. */
export function routeKey(route: Route): string {
  return `${route.direct ?? ""}|${route.relay?.url ?? ""}|${route.relay?.node ?? ""}`;
}

/** Opens the direct way and, when that takes long or fails, the relay
 *  beside it. The first to open is the connection; the other is dropped.
 *  Rejects when neither opens. */
export function openRoute(route: Route, events: SocketEvents): Promise<Opened> {
  return new Promise((resolve, reject) => {
    let winner: Socket | undefined;
    let pending = 0;
    let over = false;
    const attempt = (relayed: boolean, open: (events: SocketEvents) => Promise<Socket>) => {
      pending++;
      let mine: Socket | undefined;
      // Only the connection that won is heard.
      const mineOnly: SocketEvents = {
        onText: (text) => mine && mine === winner && events.onText(text),
        onClose: () => mine && mine === winner && events.onClose(),
      };
      open(mineOnly).then(
        (socket) => {
          pending--;
          if (over) return socket.close();
          over = true;
          window.clearTimeout(headStart);
          window.clearTimeout(limit);
          winner = mine = socket;
          resolve({ socket, relayed });
        },
        () => {
          pending--;
          if (over) return;
          if (!relayed && tryRelay()) return;
          if (pending === 0) giveUp();
        },
      );
    };
    const giveUp = () => {
      if (over) return;
      over = true;
      window.clearTimeout(headStart);
      window.clearTimeout(limit);
      reject(new Error("cannot connect"));
    };
    let relayTried = false;
    /** Starts the way through the relay, once. False when there is none. */
    const tryRelay = () => {
      const meeting = route.relay;
      if (!meeting) return false;
      if (!relayTried) {
        relayTried = true;
        attempt(true, (events) => openTunnel(meeting, events));
      }
      return true;
    };
    const limit = window.setTimeout(giveUp, LIMIT);
    let headStart: number | undefined;
    const direct = route.direct;
    if (direct) {
      attempt(false, (events) => openSocket(direct, events));
      headStart = window.setTimeout(tryRelay, HEAD_START);
    } else if (!tryRelay()) {
      giveUp();
    }
  });
}
