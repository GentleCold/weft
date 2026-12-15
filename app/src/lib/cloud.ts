import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { hexToBytes } from "@noble/hashes/utils.js";

import type { CloudRequest, CloudReply, Endpoint, HubHandshake } from "../proto";
import { hex, utf8 } from "./bytes";
import { openSocket, type Socket, type SocketEvents } from "./socket";

const hash = (value: string) => sha256(utf8.encode(value));
export const relayKey = (privateKey: string) => hex(hash("weft relay access\n" + privateKey));

/** Only the first frame on this socket is signed. It includes the exact
 * operation and token. A new connection always needs a new nonce. */
export function openControl(relay: string, privateKey: string, events: SocketEvents): Promise<Socket> {
  return new Promise((resolve, reject) => {
    let socket: Socket | undefined;
    let ready = false;
    let closed = false;
    const fail = () => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      socket?.close();
      if (ready) events.onClose();
      else reject(new Error("Worker handshake failed"));
    };
    const timer = setTimeout(fail, 18000);
    openSocket(relay + "/weft/v1", {
      onClose: fail,
      onText: (text) => {
        if (closed) return;
        if (ready) return events.onText(text);
        let frame: HubHandshake;
        try { frame = JSON.parse(text); } catch { return fail(); }
        if (!socket || frame.type !== "nonce" || !/^[0-9a-f]{64}$/.test(frame.nonce)) return fail();
        if (frame.upgrade_key !== undefined && !/^[0-9a-f]{64}$/.test(frame.upgrade_key)) return fail();
        const upgrade = frame.upgrade_key;
        clearTimeout(timer);
        const ws = socket;
        let nonce = frame.nonce;
        ready = true;
        resolve({
          close: () => { closed = true; ws.close(); },
          send(body) {
            if (!nonce) return ws.send(body);
            const seed = hash("weft device signing v1\n" + privateKey);
            const input = utf8.encode("weft hub proof v1\n" + nonce + "\n" + body);
            const signing_key = hex(ed25519.getPublicKey(seed));
            const signature = hex(ed25519.sign(input, seed));
            const signed: HubHandshake = { type: "signed", body, signing_key, signature };
            if (upgrade) {
              const shared = x25519.getSharedSecret(hexToBytes(privateKey), hexToBytes(upgrade));
              const relay_hash = hex(hash(relayKey(privateKey)));
              const data = ["weft hub upgrade v1", nonce, signing_key, signature, relay_hash].join("\n");
              signed.binding = { relay_hash, mac: hex(hmac(sha256, shared, utf8.encode(data))) };
            }
            nonce = "";
            ws.send(JSON.stringify(signed));
          },
        });
      },
    }).then((opened) => {
      if (closed) return opened.close();
      socket = opened;
      opened.send(JSON.stringify({ type: "identify" } satisfies HubHandshake));
    }).catch(fail);
  });
}

/** One short control exchange. Never send a device credential to a machine. */
export async function control(relay: string, privateKey: string, message: CloudRequest): Promise<CloudReply> {
  return new Promise((resolve, reject) => {
    let socket: Socket | undefined;
    let done = false;
    const end = (reply?: CloudReply) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket?.close();
      if (reply) resolve(reply);
      else reject(new Error("Worker unavailable"));
    };
    const timer = setTimeout(end, 20000);
    openControl(relay, privateKey, {
      onText: (text) => {
        try {
          const reply: CloudReply = JSON.parse(text);
          switch (reply.type) {
            case "challenge": if (/^[0-9a-f]{32}$/.test(reply.challenge)) return end(reply); break;
            case "enrolled":
              if (/^[0-9a-f]{32}$/.test(reply.id) && /^[0-9a-f]{64}$/.test(reply.token)) return end(reply);
              break;
            case "invitation": if (/^W1-[0-9a-f]{32}$/.test(reply.code)) return end(reply); break;
            case "devices": if (Array.isArray(reply.devices)) return end(reply); break;
            case "rejected": if (typeof reply.reason === "string") return end(reply); break;
          }
        } catch { /* Unknown protocol. */ }
        end({ type: "rejected", reason: "Check the Worker version." });
      },
      onClose: () => end(),
    }).then((opened) => {
      if (done) return opened.close();
      socket = opened;
      socket.send(JSON.stringify(message));
    }).catch(() => end());
  });
}

export async function enroll(relay: string, code: string) {
  const keys = x25519.keygen();
  const name = navigator.userAgent.match(/iPhone|iPad|Android|Macintosh|Windows|Linux/)?.[0] || "Weft";
  const verifier = hex(crypto.getRandomValues(new Uint8Array(32)));
  const privateKey = hex(keys.secretKey);
  const reply = await control(relay, privateKey, {
    proof: hex(hash(verifier)), relay_hash: hex(hash(relayKey(privateKey))),
    type: "enroll", role: "client", code, name, public_key: hex(keys.publicKey),
  });
  if (reply.type === "rejected") return reply;
  if (reply.type !== "challenge") return;
  return { relay, challenge: reply.challenge, verifier, privateKey };
}

const secrets = new Map<string, string>();
export function machineSecret(privateKey: string, endpoint: Endpoint): string | undefined {
  const key = privateKey + endpoint.public_key;
  if (!secrets.has(key)) {
    try {
      const shared = x25519.getSharedSecret(hexToBytes(privateKey), hexToBytes(endpoint.public_key));
      secrets.set(key, hex(sha256(utf8.encode("weft peer v1\n" + hex(shared)))));
    } catch {
      return undefined;
    }
  }
  return secrets.get(key);
}
