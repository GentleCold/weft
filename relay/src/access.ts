import type { CloudReply, CloudRequest, DeviceInfo, DeviceRole, HubHandshake } from "../../app/src/proto";
import { bytes, digest, hex, random, type Vault } from "./vault";

type Keys = { public_key: string; signing_key: string; relay_hash: string };
type Device = Omit<DeviceInfo, "current"> & Partial<Keys> & { public_key: string; hash: string; retryUntil?: number };
interface Ticket {
  hash: string;
  expires: number;
  role: DeviceRole;
  challenge?: Keys & { id: string; name: string; approved?: boolean; proof: string; until: number };
}
interface Accounts {
  devices: Device[];
  bootstrap?: string;
  joining?: { device: Device; expires: number }[];
  tickets: Ticket[];
  attempts?: number[];
}

const now = () => Math.floor(Date.now() / 1000);
const refused = (reason: string): CloudReply => ({ type: "rejected", reason });
const credentials = "Check the invitation, code and expiry time.";

const key = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

/** Verify the exact bytes before parsing. Access separately checks that
 * the signer is the device registered for this token or pending approval. */
export async function verifyProof(frame: HubHandshake, nonce: string): Promise<boolean> {
  if (frame.type !== "signed" || !key(frame.signing_key) || typeof frame.body !== "string" ||
      typeof frame.signature !== "string" || !/^[0-9a-f]{128}$/.test(frame.signature)) return false;
  const publicKey = await crypto.subtle.importKey("raw", bytes(frame.signing_key), "Ed25519", false, ["verify"]);
  const signature = Uint8Array.from(frame.signature.match(/../g)!, (byte) => parseInt(byte, 16));
  const input = new TextEncoder().encode("weft hub proof v1\n" + nonce + "\n" + frame.body);
  return crypto.subtle.verify("Ed25519", publicKey, signature, input);
}

/** Calls that change the registry are serialized by the owning object.
 *  Only a fingerprint of the first invitation is deployed with the Worker. */
export class Access {
  private upgrade?: { privateKey: CryptoKey; publicKey: string };

  private constructor(private vault: Vault, private data: Accounts) {}

  static async load(vault: Vault, bootstrap: string, expires: number) {
    const data = await vault.read<Accounts>("accounts") ?? { devices: [], tickets: [] } as Accounts;
    if ("mailed" in data) {
      // A pending approval in the old format did not bind a signing key.
      delete data.mailed;
      delete data.joining;
      data.tickets = [];
      await vault.put("accounts", data);
    }
    // A cold start must never revive a spent or expired invitation. Before
    // the first device joins, a new bootstrap hash can replace the old one.
    if (!data.devices.length && data.bootstrap !== bootstrap) {
      data.bootstrap = bootstrap;
      delete data.joining;
      data.tickets = Number.isSafeInteger(expires) && expires > now()
        ? [{ hash: bootstrap, expires: Math.min(expires, now() + 600), role: "client" }] : [];
      await vault.put("accounts", data);
    }
    const access = new Access(vault, data);
    if (data.devices.some((d) => d.signing_key === undefined)) {
      const pair = await crypto.subtle.generateKey("X25519", false, ["deriveBits"]) as CryptoKeyPair;
      const raw = await crypto.subtle.exportKey("raw", pair.publicKey) as ArrayBuffer;
      access.upgrade = { privateKey: pair.privateKey, publicKey: hex(new Uint8Array(raw)) };
    }
    return access;
  }

  private async save(next: Accounts) {
    await this.vault.put("accounts", next);
    this.data = next;
    if (this.upgrade && next.devices.every((d) => d.signing_key)) this.upgrade = undefined;
  }

  get upgradeKey() { return this.upgrade?.publicKey; }

  /** An existing cloud device proves possession of the original X25519
   * key before we persist its signing key. Never rebind a signed record. */
  async bind(token: string, nonce: string, frame: Extract<HubHandshake, { type: "signed" }>) {
    const binding = frame.binding;
    if (!this.upgrade || !key(token) || !key(binding?.relay_hash) || !key(binding.mac)) return;
    const hash = await digest(token);
    const old = this.data.devices.find((d) => d.hash === hash && d.signing_key === undefined);
    if (!old) return;
    const peer = await crypto.subtle.importKey("raw", bytes(old.public_key), "X25519", false, []);
    const algorithm = { name: "X25519", public: peer };
    const shared = await crypto.subtle.deriveBits(algorithm, this.upgrade.privateKey, 256);
    if (!new Uint8Array(shared).some(Boolean)) return;
    const mac = await crypto.subtle.importKey("raw", shared, { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    const input = ["weft hub upgrade v1", nonce, frame.signing_key, frame.signature, binding.relay_hash].join("\n");
    if (!await crypto.subtle.verify("HMAC", mac, bytes(binding.mac), new TextEncoder().encode(input))) return;
    const devices = this.data.devices.map((d) => d === old
      ? { ...d, signing_key: frame.signing_key, relay_hash: binding.relay_hash } : d);
    await this.save({ ...this.data, devices });
  }

  find(id?: string) {
    return this.data.devices.find((device) => device.id === id);
  }

  clients() {
    return this.data.devices.filter((one) => one.role === "client" && one.signing_key).map((one) => one.public_key);
  }

  async authenticate(token: string, signer: string, role?: DeviceRole) {
    if (!key(token)) return;
    const hash = await digest(token);
    const matches = (device: Device) => device.hash === hash && device.signing_key === signer;
    const registered = this.data.devices.find(matches);
    if (registered?.retryUntil && role === "machine") {
      const devices = this.data.devices.map((d) => d === registered ? { ...d, retryUntil: undefined } : d);
      await this.save({ ...this.data, devices });
    }
    if (registered || !role) return registered;
    const joining = (this.data.joining ?? []).filter((one) => one.expires > now());
    const pending = joining.find((one) => matches(one.device) && one.device.role === role);
    if (!pending) return;
    await this.save({ ...this.data, devices: [...this.data.devices, pending.device],
      joining: joining.filter((one) => one !== pending) });
    return pending.device;
  }

  async invite(role: DeviceRole): Promise<string> {
    const tickets = this.data.tickets.filter((one) => one.expires > now());
    if (tickets.length >= 32) throw new Error("too many invitations");
    const code = "W1-" + random();
    tickets.push({ role, hash: await digest(code), expires: now() + 600 });
    await this.save({ ...this.data, tickets });
    return code;
  }

  async enroll(message: Extract<CloudRequest, { type: "enroll" }>, signer: string): Promise<CloudReply> {
    if (typeof message.code !== "string" || !/^W1-[a-f0-9]{32}$/.test(message.code) ||
      !key(message.public_key) || !key(message.proof) || !key(message.relay_hash) ||
      typeof message.name !== "string" || message.name.length > 100 || this.data.devices.length >= 64) {
      return refused(credentials);
    }
    const hash = await digest(message.code);
    const next = structuredClone(this.data);
    const ticket = next.tickets.find((one) => one.hash === hash && one.role === message.role && one.expires > now());
    if (!ticket) return refused(credentials);
    next.attempts = (next.attempts ?? []).filter((time) => time > now() - 3600);
    if (next.attempts.length >= 12 || (ticket.challenge?.until ?? 0) > now() + 240) {
      return refused("Please wait before requesting another code.");
    }
    const id = random();
    ticket.challenge = { id, proof: message.proof, name: message.name, public_key: message.public_key,
      signing_key: signer, relay_hash: message.relay_hash, until: now() + 300 };
    next.attempts.push(now());
    await this.save(next);
    return { type: "challenge", challenge: id };
  }

  async approve(id: string): Promise<string | undefined> {
    if (!/^[a-f0-9]{32}$/.test(id)) return;
    const next = structuredClone(this.data);
    const challenge = next.tickets.find((item) => item.challenge?.id === id && item.expires > now())?.challenge;
    if (!challenge?.proof || challenge.approved || challenge.until <= now()) return;
    challenge.approved = true;
    await this.save(next);
    return "approved";
  }

  async verify(message: Extract<CloudRequest, { type: "verify" }>, signer: string): Promise<CloudReply> {
    const { challenge: id, verifier } = message;
    if (typeof id !== "string" || !/^[0-9a-f]{32}$/.test(id) ||
        typeof verifier !== "string" || !/^[0-9a-f]{64}$/.test(verifier)) return refused(credentials);
    // The same device can retry a lost reply until its first hello.
    const token = await digest("weft approval v1\n" + id + "\n" + verifier);
    const hash = await digest(token);
    const machine = this.data.devices.find((d) => d.hash === hash && d.signing_key === signer);
    if (machine?.retryUntil && machine.retryUntil > now()) return { type: "enrolled", id: machine.id, token };
    const pending = this.data.joining?.find((entry) => entry.device.hash === hash && entry.expires > now());
    if (pending?.device.signing_key === signer) return { type: "enrolled", id: pending.device.id, token };
    const next = structuredClone(this.data);
    const ticket = next.tickets.find((item) => item.challenge?.id === id && item.expires > now());
    const challenge = ticket?.challenge;
    if (!ticket || challenge?.signing_key !== signer || challenge.until <= now() || await digest(verifier) !== challenge.proof) {
      return refused(credentials);
    }
    if (!challenge.approved) return { type: "challenge", challenge: id };
    next.joining = next.joining?.filter((one) => one.expires > now()) ?? [];
    if (next.devices.length + next.joining.length >= 64) return refused(credentials);
    next.tickets = next.tickets.filter((item) => item !== ticket);
    const device = { id: random(), role: ticket.role, name: challenge.name, public_key: challenge.public_key,
      signing_key: signer, relay_hash: challenge.relay_hash, hash, added: now() };
    // Machine enrollment saves the identity and exits. Its first service
    // start may be days later. Only the lost-response retry window expires.
    if (ticket.role === "machine") next.devices.push({ ...device, retryUntil: now() + 600 });
    else next.joining.push({ device, expires: now() + 600 });
    await this.save(next);
    return { type: "enrolled", id: device.id, token };
  }

  list(current: string): CloudReply {
    return { type: "devices", devices: this.data.devices.map(({ id, name, role, added }) =>
      ({ id, name, role, added, current: id === current })) };
  }

  async revoke(id: string) {
    const devices = this.data.devices.filter((one) => one.id !== id);
    // Outstanding invitations may have been copied from this device.
    await this.save({ ...this.data, devices, tickets: [], joining: [] });
  }
}
