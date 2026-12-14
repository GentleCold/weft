// A pairing code: the relay, the hub's room in it, and a secret the hub
// trades for its token once. `crates/hub/src/pairing.rs` writes the code and
// says how.

import { PROTOCOL_VERSION, type Release } from "../proto";
import { hex } from "./bytes";
import type { Socket } from "./socket";
import { HUB_NODE, openTunnel, WrongSecret } from "./tunnel";

export interface PairingCode {
  /** The relay the hub listens in: `wss://host`. */
  relay: string;
  room: string;
  secret: string;
}

/** How a try to join with a code went. A hub that refuses names a release,
 *  unless it is from before 0.1.5. `spent` says the hub is there and no
 *  longer knows the code: it was used, or its ten minutes are over. */
export type Joined =
  | { token: string }
  | { refused: string; release: Release | null }
  | { spent: true }
  | { unreachable: true };

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** The hub answers at once; this long without a word means it is not there.
 *  Longer than a tunnel takes to give up, so that a late one is not left open. */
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
  if (bytes.length < 27 || sum !== bytes.reduce((so, byte) => (so * 31 + byte) & 255, 0xa5)) return null;
  const relay = new TextDecoder().decode(Uint8Array.from(bytes.slice(26)));
  return {
    relay: relay.startsWith("ws://") ? relay : `wss://${relay}`,
    room: hex(Uint8Array.from(bytes.slice(10, 26))),
    secret: hex(Uint8Array.from(bytes.slice(0, 10))),
  };
}

/** Opens a tunnel to the hub that is locked with the code's secret, shows
 *  the secret and hears what the hub says. */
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
        const answer = JSON.parse(text) as { type: string; token?: string; reason?: string; release?: Release };
        if (answer.type === "paired" && answer.token) settle({ token: answer.token });
        else settle({ refused: answer.reason ?? "", release: answer.release ?? null });
      },
      onClose: () => settle({ unreachable: true }),
    };
    openTunnel({ url: code.relay, room: code.room, node: HUB_NODE, secret: code.secret }, events).then(
      (opened) => {
        socket = opened;
        socket.send(JSON.stringify({ type: "pair", protocol: PROTOCOL_VERSION, code: code.secret }));
      },
      (error) => settle(error instanceof WrongSecret ? { spent: true } : { unreachable: true }),
    );
  });
}
