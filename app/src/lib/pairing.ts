// A pairing code: where the hub is, and a secret the hub trades for its
// token once. A hub that listens in a relay makes a longer code that also
// says where the relay is. `crates/hub/src/pairing.rs` writes the codes and
// says how.

import { PROTOCOL_VERSION } from "../proto";
import { type Address, wsUrl } from "./address";
import { openRoute } from "./route";
import type { Socket } from "./socket";
import { hex, HUB_NODE } from "./tunnel";

export interface PairingCode {
  hub: Address;
  secret: string;
  /** The relay the hub listens in and its room there, when the code names one. */
  relay?: { url: string; room: string };
}

/** How a try to join with a code went. */
export type Joined = { token: string } | { refused: string } | { unreachable: true };

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** The hub answers at once; this long without a word means it is not there.
 *  Longer than a route takes to give up, so that a late connection is not left open. */
const ANSWER_LIMIT = 15_000;

/** Reads a typed, pasted or scanned code. Null when it is not one: a
 *  letter is wrong or missing. Case, spaces and dashes do not matter, and
 *  the letters O, I and L are read as the digits they look like. */
export function readCode(text: string): PairingCode | null {
  const letters = text.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  const bytes: number[] = [];
  let [held, bits] = [0, 0];
  for (const letter of letters) {
    const value = ALPHABET.indexOf(letter);
    if (value < 0) return null;
    held = (held << 5) | value;
    bits += 5;
    if (bits < 8) continue;
    bits -= 8;
    bytes.push(held >> bits);
    held &= (1 << bits) - 1;
  }
  const sum = bytes.pop();
  const check = (seed: number) => sum === bytes.reduce((so, byte) => (so * 31 + byte) & 255, seed);
  if (bytes.length >= 9 && check(0x5a)) return readPlain(bytes);
  if (bytes.length >= 23 && check(0xa5)) return readRelayed(bytes);
  return null;
}

/** The code of a hub without a relay: secret, port, host. */
function readPlain(bytes: number[]): PairingCode | null {
  const port = bytes[5] * 256 + bytes[6];
  const rest = bytes.slice(7);
  // A name follows a zero byte; anything else is the four bytes of an IPv4 address.
  const host = rest[0] === 0 ? text(rest.slice(1)) : rest.join(".");
  if (!host || port === 0 || (rest[0] !== 0 && rest.length !== 4)) return null;
  return { hub: { host, port }, secret: hex(Uint8Array.from(bytes.slice(0, 5))) };
}

/** The code of a hub that listens in a relay: secret, port, host, room, relay. */
function readRelayed(bytes: number[]): PairingCode | null {
  const port = bytes[10] * 256 + bytes[11];
  // The four bytes of an IPv4 address follow a zero byte; a name follows its length.
  const named = bytes[12];
  const hostEnd = 13 + (named || 4);
  const host = named ? text(bytes.slice(13, hostEnd)) : bytes.slice(13, hostEnd).join(".");
  const room = bytes.slice(hostEnd, hostEnd + 8);
  const relay = text(bytes.slice(hostEnd + 8));
  if (!host || port === 0 || room.length !== 8 || !relay) return null;
  return {
    hub: { host, port },
    secret: hex(Uint8Array.from(bytes.slice(0, 10))),
    relay: { url: relay.startsWith("ws://") ? relay : `wss://${relay}`, room: hex(Uint8Array.from(room)) },
  };
}

function text(bytes: number[]): string {
  return new TextDecoder().decode(Uint8Array.from(bytes));
}

/** Shows the hub the secret of a code and hears what it says. A hub that
 *  does not answer at its address is asked through the relay the code names. */
export function join(code: PairingCode): Promise<Joined> {
  return new Promise((resolve) => {
    let socket: Socket | undefined;
    const settle = (joined: Joined) => {
      window.clearTimeout(timer);
      socket?.close();
      resolve(joined);
    };
    const timer = window.setTimeout(() => settle({ unreachable: true }), ANSWER_LIMIT);
    const events = {
      onText: (text: string) => {
        const answer = JSON.parse(text) as { type: string; token?: string; reason?: string };
        if (answer.type === "paired" && answer.token) settle({ token: answer.token });
        else settle({ refused: answer.reason ?? "" });
      },
      onClose: () => settle({ unreachable: true }),
    };
    const relay = code.relay && { ...code.relay, node: HUB_NODE, secret: code.secret };
    openRoute({ direct: wsUrl(code.hub), relay }, events).then(
      (opened) => {
        socket = opened.socket;
        socket.send(JSON.stringify({ type: "pair", protocol: PROTOCOL_VERSION, code: code.secret }));
      },
      () => settle({ unreachable: true }),
    );
  });
}
