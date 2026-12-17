// A connection to a machine. Every one goes through the relay
// (`relay/src/index.ts`), which pairs this socket with one the other end
// opens and passes frames between them. What they say is locked from end to
// end (`noise.ts`), so the relay reads none of it.
// `crates/common/src/relay.rs` is the other end and says how frames look.

import { UPLOAD_HEADER, UPLOAD_PART } from "../proto";
import { utf8 } from "./bytes";
import { type Lock, startHandshake, tunnelKey } from "./noise";
import { openSocket, type Socket, type SocketEvents, type Transport } from "./socket";

/** A machine as the relay knows it. */
export interface Meeting {
  /** The relay: `wss://host`. */
  url: string;
  /** The room this machine listens in. */
  room: string;
  /** The machine id. */
  node: string;
  /** Derived from the two peers’ keys. */
  secret: string;
  /** Derived from this device credential, independent of the Noise key. */
  relayKey: string;
}

const LAST = 0;
const MORE = 1;
const PING = 2;
const PONG = 3;
const BLOCK = 4;
/** How much of a text frame goes into one message; one holds 65535 bytes at most. */
const PIECE = 60_000;
/** The other end gets this long to take the tunnel and shake hands. */
const HANDSHAKE_LIMIT = 10_000;
/** A text frame put together from pieces may grow to this. */
const FRAME_MAX = 64 << 20;

/** A relay as it is shown and typed: without `wss://`, which is what every
 *  relay but one on a developer's machine starts with. */
export function bareRelay(url: string): string {
  return url.replace(/\/[a-f0-9]{32}$/, "").replace(/^wss:\/\//, "");
}

/** Resolve only after the peer proves possession of the tunnel key.
 *  The browser always uses /connect. The /agent route is daemon-only. */
export function openTunnel(meeting: Meeting, events: SocketEvents): Promise<Socket> {
  return new Promise((resolve, reject) => {
    if (!/^[0-9a-f]{32}$/.test(meeting.room) || !/^[0-9a-z-]{32,36}$/.test(meeting.node)) {
      throw new Error("Invalid machine route");
    }
    const handshake = startHandshake(tunnelKey(meeting.secret), meeting.room, meeting.node);
    let socket: Transport | undefined;
    let locks: { send: Lock; receive: Lock } | undefined;
    let said = false;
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
      else reject(new Error("cannot connect through the relay"));
    };
    let timer: number | undefined;
    const seal = (flag: number, piece: Uint8Array) => {
      const plain = new Uint8Array(piece.length + 1);
      plain[0] = flag;
      plain.set(piece, 1);
      socket!.send(locks!.send.seal(plain));
    };
    const tunnel: Socket = {
      drain: (transfer) => socket?.drain?.(transfer),
      send: (text, block) => {
        if (failed) return;
        const bytes = utf8.encode(text);
        if (block) {
          if (bytes.length > UPLOAD_HEADER || block.length > UPLOAD_PART) throw new RangeError("upload too large");
          const plain = new Uint8Array(bytes.length + block.length + 2);
          plain[0] = BLOCK;
          plain.set(bytes, 1);
          plain[bytes.length + 1] = 10;
          plain.set(block, bytes.length + 2);
          socket!.send(locks!.send.seal(plain));
          return;
        }
        for (let at = 0; at === 0 || at < bytes.length; at += PIECE) {
          seal(at + PIECE < bytes.length ? MORE : LAST, bytes.subarray(at, at + PIECE));
          if (failed) break;
        }
      },
      close: () => socket?.close(),
    };
    const receive = (packet: Uint8Array) => {
      if (!said || packet.length < 17 || packet.length > 65_535) return fail();
      if (!locks) {
        locks = handshake.finish(packet);
        window.clearTimeout(timer);
        return resolve(tunnel);
      }
      const plain = locks.receive.open(packet);
      const [flag, piece] = [plain[0], plain.subarray(1)];
      if (flag === PING || flag === PONG) {
        if (piece.length) return fail();
        if (flag === PING) seal(PONG, new Uint8Array());
        return;
      }
      if (flag === BLOCK) {
        const split = piece.indexOf(10);
        if (pieces.length || split <= 0 || split > 1024 || split + 1 >= piece.length) return fail();
        const header = new TextDecoder("utf-8", { fatal: true }).decode(piece.subarray(0, split));
        return events.onText(header, piece.subarray(split + 1));
      }
      // Each MORE contributes a full piece. A stream of tiny fragments
      // cannot allocate an unbounded number of views before the byte cap.
      if (flag === MORE) {
        if (piece.length !== PIECE || held + PIECE >= FRAME_MAX) return fail();
      } else if (flag === LAST && piece.length <= PIECE && held + piece.length <= FRAME_MAX) {
        if (!held) return events.onText(new TextDecoder().decode(piece));
        if (!piece.length) return fail();
      } else return fail();
      pieces.push(piece);
      held += piece.length;
      if (flag === MORE) return events.onProgress?.();
      const whole = new Uint8Array(held);
      pieces.reduce((at, piece) => (whole.set(piece, at), at + piece.length), 0);
      [pieces, held] = [[], 0];
      events.onText(new TextDecoder().decode(whole));
    };
    openSocket(`${meeting.url}/${meeting.room}/connect/${meeting.node}`, {
      signal: events.signal,
      onText: (text) => {
        // The channel may drain a greeting in the same task as open,
        // before the promise continuation below installs the socket.
        if (said || text !== "ready") return fail();
        said = true;
        socket?.send(handshake.first);
      },
      onBinary: (packet) => {
        try {
          receive(packet);
        } catch {
          // A frame that does not open: the secrets differ, or the tunnel is broken.
          fail();
        }
      },
      onClose: fail,
    }, meeting.relayKey).then((opened) => {
      if (failed) return opened.close();
      socket = opened;
      timer = window.setTimeout(fail, HANDSHAKE_LIMIT);
      if (said) opened.send(handshake.first);
    }, fail);
  });
}
