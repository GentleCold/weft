import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { hexToBytes } from "@noble/hashes/utils.js";

import { binding } from "./remote";
import type { RemoteRecord } from "../proto";
import { PROTOCOL_VERSION } from "../proto";
import type { CloudRequest, CloudReply, Endpoint, HubHandshake } from "../proto";
import { open, prepareDevice, seal } from "./credentials";
import { hex, utf8 } from "./bytes";
import { openSocket, type Socket, type SocketEvents } from "./socket";

const hash = (value: string) => sha256(utf8.encode(value));
export function remoteDecision({ ticket, action }: RemoteRecord) {
  const { nonce, argv, title, prompt } = action;
  const digest = hex(hash(JSON.stringify([nonce, argv, title, prompt])));
  return digest === ticket.request.digest ? hex(hash(binding(ticket))) : undefined;
}

export const relayKey = (privateKey: string) => hex(hash("weft relay access\n" + privateKey));
export const referenceScope = (owner: string, prompt: string, marker: string) =>
  hex(hash(`weft reference v1\n${owner}\n${prompt}\n${marker}`));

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
      signal: events.signal,
      onClose: fail,
      onText: (text) => {
        if (closed) return;
        if (ready) return events.onText(text);
        let frame: HubHandshake;
        try { frame = JSON.parse(text); } catch { return fail(); }
        if (!socket || frame.type !== "nonce" || !/^[0-9a-f]{64}$/.test(frame.nonce)) return fail();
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

type Action<T> = T extends CloudRequest ? Omit<T, "protocol"> : never;

/** One short control exchange. Never send a device credential to a machine. */
export async function control(relay: string, privateKey: string, message: Action<CloudRequest>): Promise<CloudReply> {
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
            case "domain_proof": if (/^[0-9a-f]{64}$/.test(reply.proof)) return end(reply); break;
            case "challenge": if (/^[0-9a-f]{64}$/.test(reply.challenge)) return end(reply); break;
            case "enrolled":
              if (/^[0-9a-f]{32}$/.test(reply.id) && /^[0-9a-f]{64}$/.test(reply.token)) return end(reply);
              break;
            case "invitation": if (/^W2-[a-f0-9]{32}-[0-9a-f]{32}$/.test(reply.code)) return end(reply); break;
            case "left": if (message.type === "leave") return end(reply); break;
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
      socket.send(JSON.stringify({ ...message, protocol: PROTOCOL_VERSION } satisfies CloudRequest));
    }).catch(() => end());
  });
}

export async function verifyDomain(relay: string, privateKey: string, token: string) {
  if (!relay.startsWith("wss://")) return false;
  const nonce = hex(crypto.getRandomValues(new Uint8Array(32)));
  const reply = await control(relay, privateKey, { type: "verify_domain", nonce });
  if (reply.type !== "domain_proof") return false;
  const secret = utf8.encode(hex(hash(token)) + "\n" + hex(hash(relayKey(privateKey))));
  const mac = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const input = utf8.encode(`weft worker domain v1\n${relay}\n${nonce}`);
  return crypto.subtle.verify("HMAC", mac, new Uint8Array(hexToBytes(reply.proof)), input);
}

export function checkDigits(challenge: string): string {
  const digits = String(parseInt(challenge.slice(0, 8), 16) % 1_000_000).padStart(6, "0");
  return digits.slice(0, 3) + " " + digits.slice(3);
}

export function invitation(input: string) {
  const code = input.trim().toLowerCase().replace(/^w2-/, "W2-");
  const match = /^W2-([0-9a-f]{32})-([0-9a-f]{32}|[0-9a-f]{64})$/.exec(code);
  return match && { code, prefix: match[1], first: match[2].length === 64 };
}

interface Enrollment {
  privateKey: string;
  verifier: string;
  name: string;
  challenge?: string;
}

// Save before sending. Retrying the same code, even after a restart,
// must use the same signer, verifier and (once known) challenge.
const enrollment = "weft.enrollment.";
export function clearEnrollment(context: string) {
  localStorage.removeItem(enrollment + context);
}

export async function enroll(domain: string, ticket: NonNullable<ReturnType<typeof invitation>>) {
  const { code, prefix, first } = ticket;
  const relay = domain + "/" + prefix;
  const context = hex(hash("weft enrollment " + PROTOCOL_VERSION + "\n" + domain + "\n" + code));
  // Keep independent attempts separate. A stale encrypted attempt can no
  // longer be redeemed once both invitation and retry windows have elapsed.
  for (const key of Object.keys(localStorage)) {
    if (key.startsWith(enrollment)) {
      const record = JSON.parse(localStorage.getItem(key) ?? "null");
      if (!record?.until || record.until <= Date.now()) localStorage.removeItem(key);
    }
  }
  const read = localStorage.getItem(enrollment + context);
  const save = async (attempt: Enrollment) => {
    const sealed = await seal(context, JSON.stringify(attempt));
    localStorage.setItem(enrollment + context, JSON.stringify({ until: Date.now() + 1_200_000, sealed }));
  };
  const saved = read && JSON.parse(read);
  const attempt: Enrollment = saved ? JSON.parse(await open(context, saved.sealed)) : {
    name: navigator.userAgent.match(/iPhone|iPad|Android|Macintosh|Windows|Linux/)?.[0] || "Weft",
    privateKey: hex(x25519.keygen().secretKey),
    verifier: hex(crypto.getRandomValues(new Uint8Array(32))),
  };
  const { privateKey, verifier, name } = attempt;
  if (!attempt.challenge) {
    await prepareDevice();
    await save(attempt);
    const reply = await control(relay, privateKey, {
      proof: hex(hash(verifier)), relay_hash: hex(hash(relayKey(privateKey))),
      type: "enroll", role: "client", code, name, public_key: hex(x25519.getPublicKey(hexToBytes(privateKey))),
    });
    if (reply.type === "rejected") return reply;
    if (reply.type !== "challenge") return;
    if (reply.protocol !== PROTOCOL_VERSION) return { type: "rejected" as const, reason: "check protocol" };
    attempt.challenge = reply.challenge;
    await save(attempt);
  }
  return { relay, challenge: attempt.challenge, verifier, privateKey, first, context };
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
