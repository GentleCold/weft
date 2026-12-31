import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { hexToBytes } from "@noble/hashes/utils.js";

import { UPLOAD_LIMIT, type SharedMessage, type SharingClient } from "../proto";
import { fromBase64, hex, toBase64, utf8 } from "./bytes";
import { signingSeed } from "./credentials";
import { SHARED_BODY, SHARED_PART, sharedProof } from "./sharedEnvelope";

type Header = Pick<SharedMessage, "id" | "sender" | "ephemeral" | "parts">;
type Description = { text: string; at: number; file?: { name: string; size: number; digest: string } };

const keyOf = (raw: Uint8Array) =>
  crypto.subtle.importKey("raw", new Uint8Array(raw), "AES-GCM", false, ["encrypt", "decrypt"]);
const context = (hub: string, { id, sender, ephemeral, parts }: Header, recipient?: string) =>
  utf8.encode(JSON.stringify(["weft shared v1", hub, id, sender, ephemeral, parts, recipient]));

// A new key for each message. Nonce zero is reserved for its description.
// Each recipient wrap has an independent, single-use key.
function params(additionalData: Uint8Array<ArrayBuffer>, index = 0) {
  const iv = new Uint8Array(12);
  new DataView(iv.buffer).setUint32(8, index);
  return { name: "AES-GCM", iv, additionalData };
}

async function wrapKey(secret: Uint8Array, peer: string, binding: Uint8Array) {
  const shared = x25519.getSharedSecret(secret, hexToBytes(peer));
  return keyOf(hkdf(sha256, shared, undefined, binding, 32));
}

export const sharingIdentity = (secret: string) => ({
  public_key: hex(x25519.getPublicKey(hexToBytes(secret))),
  signing_key: hex(ed25519.getPublicKey(signingSeed(secret))),
});

export async function prepareShared(
  hub: string, secret: string, clients: SharingClient[], text: string, file?: File, limit = SHARED_BODY,
) {
  const me = sharingIdentity(secret);
  if (!clients.some(c => c.public_key === me.public_key && c.signing_key === me.signing_key) ||
      !text.trim() && !file || file && file.size > UPLOAD_LIMIT) throw new Error("invalid share");
  const bytes = file && new Uint8Array(await file.arrayBuffer());
  const description: Description = { text, at: Date.now() };
  if (file && bytes) {
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    description.file = { name: file.name, size: bytes.length, digest: hex(new Uint8Array(digest)) };
  }
  const plain = utf8.encode(JSON.stringify(description));
  if (plain.length > limit) throw new RangeError("description too long");
  const ephemeral = x25519.keygen();
  const raw = crypto.getRandomValues(new Uint8Array(32));
  const key = await keyOf(raw);
  const header = {
    id: hex(crypto.getRandomValues(new Uint8Array(16))), sender: me.signing_key,
    ephemeral: hex(ephemeral.publicKey), parts: Math.ceil((bytes?.length ?? 0) / SHARED_PART),
  };
  const binding = context(hub, header);
  const keys = await Promise.all(clients.map(async ({ public_key }): Promise<[string, string]> => {
    const info = context(hub, header, public_key);
    const wrap = await wrapKey(ephemeral.secretKey, public_key, info);
    return [public_key, toBase64(new Uint8Array(await crypto.subtle.encrypt(params(info), wrap, raw)))];
  }));
  const body = toBase64(new Uint8Array(await crypto.subtle.encrypt(params(binding), key, plain)));
  const proof = utf8.encode(sharedProof(hub, { ...header, keys, body }));
  const signature = hex(ed25519.sign(proof, signingSeed(secret)));
  return {
    message: { ...header, keys, body, signature },
    async part(index: number) {
      if (!bytes || index < 0 || index >= header.parts) throw new Error("no such part");
      const part = bytes.subarray(index * SHARED_PART, (index + 1) * SHARED_PART);
      return toBase64(new Uint8Array(await crypto.subtle.encrypt(params(binding, index + 1), key, part)));
    },
  };
}

export async function openShared(hub: string, secret: string, message: SharedMessage) {
  const recipient = hex(x25519.getPublicKey(hexToBytes(secret)));
  const wrapped = message.keys.find(([peer]) => peer === recipient)?.[1];
  if (!wrapped || !ed25519.verify(hexToBytes(message.signature), utf8.encode(sharedProof(hub, message)),
    hexToBytes(message.sender), { zip215: false })) throw new Error("invalid envelope");
  const info = context(hub, message, recipient);
  const wrap = await wrapKey(hexToBytes(secret), message.ephemeral, info);
  const key = await keyOf(new Uint8Array(await crypto.subtle.decrypt(params(info), wrap, fromBase64(wrapped))));
  const binding = context(hub, message);
  const plain = await crypto.subtle.decrypt(params(binding), key, fromBase64(message.body));
  const { text, at, file }: Description = JSON.parse(new TextDecoder().decode(plain));
  if (typeof text !== "string" || !Number.isSafeInteger(at) || (!file && !text.trim()) ||
      file && (typeof file.name !== "string" || !Number.isInteger(file.size) || file.size < 0 ||
        file.size > UPLOAD_LIMIT || typeof file.digest !== "string") ||
      Math.ceil((file?.size ?? 0) / SHARED_PART) !== message.parts) throw new Error("invalid description");
  return {
    text, at, file,
    async download(fetch: (index: number) => Promise<string>) {
      if (!file) throw new Error("no file");
      const digest = sha256.create();
      const chunks: ArrayBuffer[] = [];
      for (let i = 0; i < message.parts; i++) {
        const data = fromBase64(await fetch(i));
        const part = await crypto.subtle.decrypt(params(binding, i + 1), key, data);
        if (part.byteLength !== Math.min(SHARED_PART, file.size - i * SHARED_PART)) throw new Error("wrong length");
        digest.update(new Uint8Array(part));
        chunks.push(part);
      }
      if (hex(digest.digest()) !== file.digest) throw new Error("wrong digest");
      return new Blob(chunks);
    },
  };
}
