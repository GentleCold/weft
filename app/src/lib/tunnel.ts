// A connection to the hub or to a machine. Every one goes through the relay
// (`relay/src/index.ts`), which pairs this socket with one the other end
// opens and passes frames between them. What they say is locked from end to
// end (`noise.ts`), so the relay reads none of it.
// `crates/common/src/relay.rs` is the other end and says how frames look.

import { sha256 } from "@noble/hashes/sha2.js";

import { fromBase64, hex, toBase64, utf8 } from "./bytes";
import { type Lock, startHandshake, tunnelKey } from "./noise";
import { openSocket, type Socket, type SocketEvents } from "./socket";

/** A hub or a machine as the relay knows it. */
export interface Meeting {
  /** The relay: `wss://host`. */
  url: string;
  /** The room the hub and its machines listen in. */
  room: string;
  /** The name it listens under: `hub`, or a machine's id. */
  node: string;
  /** What both ends hold: the hub's token, or the secret of a pairing code. */
  secret: string;
  /** Derived from this device credential, independent of the Noise key. */
  relayKey?: string;
}

export const HUB_NODE = "hub";

const LAST = 0;
const MORE = 1;
const PING = 2;
const PONG = 3;
/** How much of a text frame goes into one message; one holds 65535 bytes at most. */
const PIECE = 60_000;
/** The other end gets this long to take the tunnel and shake hands. */
const HANDSHAKE_LIMIT = 10_000;
/** A text frame put together from pieces may grow to this. */
const FRAME_MAX = 64 << 20;

/** The room of the hub with this token: the start of the hash of the key
 *  its nodes show the relay to listen there. */
export function roomOf(token: string): string {
  return hex(sha256(sha256(utf8.encode(`weft relay listen\n${token}`))).subarray(0, 16));
}

/** A relay as it is shown and typed: without `wss://`, which is what every
 *  relay but one on a developer's machine starts with. */
export function bareRelay(url: string): string {
  return url.replace(/\/[a-f0-9]{32}$/, "").replace(/^wss:\/\//, "");
}

/** The other end is there and does not take this secret. */
export class WrongSecret extends Error {}

/** Resolves once the other end has shown it holds the secret; rejects when
 *  it is not listening or does not answer in time, and with `WrongSecret`
 *  when it holds another one. */
export function openTunnel(meeting: Meeting, events: SocketEvents): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const handshake = startHandshake(tunnelKey(meeting.secret), `weft relay 1\n${meeting.room}/${meeting.node}`);
    let socket: Socket | undefined;
    let locks: { send: Lock; receive: Lock } | undefined;
    let said = false;
    let late = false;
    let failed = false;
    // The pieces so far of a text frame that is still arriving.
    let pieces: Uint8Array[] = [];
    let held = 0;
    const fail = () => {
      if (failed) return;
      failed = true;
      window.clearTimeout(timer);
      socket?.close();
      if (locks) events.onClose();
      // The other end took the tunnel and then let go of it: it could not
      // read what was said under this secret.
      else if (said && !late) reject(new WrongSecret("the other end holds another secret"));
      else reject(new Error("cannot connect through the relay"));
    };
    const timer = window.setTimeout(() => {
      late = true;
      fail();
    }, HANDSHAKE_LIMIT);
    const seal = (flag: number, piece: Uint8Array) => {
      const plain = new Uint8Array(piece.length + 1);
      plain[0] = flag;
      plain.set(piece, 1);
      socket!.send(toBase64(locks!.send.seal(plain)));
    };
    const tunnel: Socket = {
      send: (text) => {
        const bytes = utf8.encode(text);
        for (let at = 0; at === 0 || at < bytes.length; at += PIECE) {
          seal(at + PIECE < bytes.length ? MORE : LAST, bytes.subarray(at, at + PIECE));
        }
      },
      close: () => socket?.close(),
    };
    const receive = (text: string) => {
      if (!locks) {
        // The relay says `ready` once the other end has taken the tunnel.
        if (!said) {
          if (text !== "ready") return fail();
          said = true;
          return socket!.send(toBase64(handshake.first));
        }
        locks = handshake.finish(fromBase64(text));
        window.clearTimeout(timer);
        return resolve(tunnel);
      }
      const plain = locks.receive.open(fromBase64(text));
      const [flag, piece] = [plain[0], plain.subarray(1)];
      if (flag === PING) return seal(PONG, new Uint8Array());
      if (flag !== LAST && flag !== MORE) return;
      pieces.push(piece);
      held += piece.length;
      if (held > FRAME_MAX) return fail();
      if (flag === MORE) return;
      const whole = new Uint8Array(held);
      pieces.reduce((at, piece) => (whole.set(piece, at), at + piece.length), 0);
      [pieces, held] = [[], 0];
      events.onText(new TextDecoder().decode(whole));
    };
    openSocket(`${meeting.url}/${meeting.room}/connect/${meeting.node}`, {
      onText: (text) => {
        try {
          receive(text);
        } catch {
          // A frame that does not open: the secrets differ, or the tunnel is broken.
          fail();
        }
      },
      onClose: fail,
    }, meeting.relayKey).then((opened) => {
      if (failed) opened.close();
      else socket = opened;
    }, fail);
  });
}
