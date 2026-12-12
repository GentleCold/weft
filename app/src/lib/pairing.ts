// A pairing code: where the hub is, and a secret the hub trades for its
// token once. `crates/hub/src/pairing.rs` writes the code and says how.

import { PROTOCOL_VERSION } from "../proto";
import { type Address, wsUrl } from "./address";
import { openSocket, type Socket } from "./socket";

export interface PairingCode {
  hub: Address;
  secret: string;
}

/** How a try to join with a code went. */
export type Joined = { token: string } | { refused: string } | { unreachable: true };

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** The hub answers at once; this long without a word means it is not there. */
const ANSWER_LIMIT = 10_000;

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
  if (bytes.length < 9 || sum !== bytes.reduce((so, byte) => (so * 31 + byte) & 255, 0x5a)) return null;
  const secret = bytes
    .slice(0, 5)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  const port = bytes[5] * 256 + bytes[6];
  const rest = bytes.slice(7);
  // A name follows a zero byte; anything else is the four bytes of an IPv4 address.
  const host = rest[0] === 0 ? new TextDecoder().decode(new Uint8Array(rest.slice(1))) : rest.join(".");
  if (!host || port === 0 || (rest[0] !== 0 && rest.length !== 4)) return null;
  return { hub: { host, port }, secret };
}

/** Shows the hub the secret of a code and hears what it says. */
export function join(code: PairingCode): Promise<Joined> {
  return new Promise((resolve) => {
    let socket: Socket | undefined;
    const settle = (joined: Joined) => {
      window.clearTimeout(timer);
      socket?.close();
      resolve(joined);
    };
    const timer = window.setTimeout(() => settle({ unreachable: true }), ANSWER_LIMIT);
    openSocket(wsUrl(code.hub), {
      onText: (text) => {
        const answer = JSON.parse(text) as { type: string; token?: string; reason?: string };
        if (answer.type === "paired" && answer.token) settle({ token: answer.token });
        else settle({ refused: answer.reason ?? "" });
      },
      onClose: () => settle({ unreachable: true }),
    }).then(
      (opened) => {
        socket = opened;
        opened.send(JSON.stringify({ type: "pair", protocol: PROTOCOL_VERSION, code: code.secret }));
      },
      () => settle({ unreachable: true }),
    );
  });
}
