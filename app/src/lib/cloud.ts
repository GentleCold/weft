import { x25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { hexToBytes } from "@noble/hashes/utils.js";

import type { CloudRequest, CloudReply, Endpoint } from "../proto";
import { hex, utf8 } from "./bytes";
import { openSocket, type Socket } from "./socket";

export const controlUrl = (relay: string) => relay + "/weft/v1";

/** One short control exchange. Never send a device credential to a machine. */
export async function control(relay: string, message: CloudRequest): Promise<CloudReply> {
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
    openSocket(controlUrl(relay), {
      onText: (text) => {
        try { end(JSON.parse(text)); } catch { end(); }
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
  const reply = await control(relay, { type: "enroll", role: "client", code, name, public_key: hex(keys.publicKey) });
  if (reply.type !== "challenge") return;
  return { relay, challenge: reply.challenge, privateKey: hex(keys.secretKey) };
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
