// The calling side of the Noise handshake `NNpsk0` (25519, ChaChaPoly,
// SHA256), which locks a tunnel through the relay: both ends prove they
// hold the same secret and agree on keys the relay never sees. The hub and
// the daemons answer it in `crates/common/src/relay.rs`.

import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";

import { utf8 } from "./bytes";

const NAME = "Noise_NNpsk0_25519_ChaChaPoly_SHA256";

/** One direction after the handshake. JSON pieces and complete binary
 *  blocks share one ordered sequence of authenticated packets. */
export interface Lock {
  seal(plain: Uint8Array): Uint8Array<ArrayBuffer>;
  /** Throws when the message is not the next one the other end sealed. */
  open(sealed: Uint8Array): Uint8Array;
}

export interface Handshake {
  /** What the caller says first. */
  first: Uint8Array<ArrayBuffer>;
  /** Reads the answer. Throws when the other end holds another secret. */
  finish(answer: Uint8Array): { send: Lock; receive: Lock };
}

/** The key a tunnel is locked with, from the secret both ends hold. */
export function tunnelKey(secret: string): Uint8Array {
  if (!/^[0-9a-f]{64}$/.test(secret)) throw new Error("Invalid client tunnel secret");
  return sha256(utf8.encode(`weft relay psk\n${secret}`));
}

/** Both peers bind the handshake to the binary transport, room and node. */
export function startHandshake(psk: Uint8Array, room: string, node: string): Handshake {
  // The names follow the Noise specification: `h` is the hash of all that
  // was said, `ck` the chaining key, `k` the key of the moment.
  let h: Uint8Array = sha256(utf8.encode(NAME));
  let ck: Uint8Array = h;
  let k: Uint8Array;
  const mixHash = (data: Uint8Array) => (h = sha256(join(h, data)));
  const mixKey = (material: Uint8Array) => ([ck, k] = hkdf(ck, material));
  mixHash(utf8.encode(`weft relay 2\n${room}/${node}`));

  // -> psk, e
  const [chained, hashed, key] = hkdf(ck, psk);
  ck = chained;
  mixHash(hashed);
  k = key;
  const mine = x25519.keygen();
  mixHash(mine.publicKey);
  mixKey(mine.publicKey);
  const proof = aead(k, 0, h).encrypt(new Uint8Array());
  mixHash(proof);

  return {
    first: join(mine.publicKey, proof),
    finish(answer) {
      if (answer.length !== 48) throw new Error("Invalid Noise handshake");
      // <- e, ee
      const theirs = answer.subarray(0, 32);
      mixHash(theirs);
      mixKey(theirs);
      mixKey(x25519.getSharedSecret(mine.secretKey, theirs));
      aead(k, 0, h).decrypt(answer.subarray(32));
      const [toThem, toMe] = hkdf(ck, new Uint8Array());
      return { send: lock(toThem), receive: lock(toMe) };
    },
  };
}

function lock(key: Uint8Array): Lock {
  let count = 0;
  return {
    seal: (plain) => aead(key, count++).encrypt(plain),
    open: (sealed) => aead(key, count++).decrypt(sealed),
  };
}

function aead(key: Uint8Array, count: number, bound?: Uint8Array) {
  const nonce = new Uint8Array(12);
  const view = new DataView(nonce.buffer);
  view.setUint32(4, count >>> 0, true);
  view.setUint32(8, Math.floor(count / 2 ** 32), true);
  return chacha20poly1305(key, nonce, bound);
}

/** Noise's key derivation: three keys out of a chaining key and new material. */
function hkdf(chaining: Uint8Array, material: Uint8Array): [Uint8Array, Uint8Array, Uint8Array] {
  const temp = hmac(sha256, chaining, material);
  const one = hmac(sha256, temp, Uint8Array.of(1));
  const two = hmac(sha256, temp, join(one, Uint8Array.of(2)));
  const three = hmac(sha256, temp, join(two, Uint8Array.of(3)));
  return [one, two, three];
}

function join(a: Uint8Array, b: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}
