import type { CloudReply, CloudRequest, DeviceApproval, DeviceInfo, DeviceRole, HubHandshake, HubToClient } from "../../app/src/proto";
import { bytes, digest, hex, random, type Vault } from "./vault";

type Keys = { public_key: string; signing_key: string; relay_hash: string };
type Device = Omit<DeviceInfo, "current" | "trusted"> & Partial<Keys> & { public_key: string; hash: string; retryUntil?: number };
interface Ticket {
  hash: string;
  expires: number;
  role: DeviceRole;
  first?: boolean;
  challenge?: Keys & { id: string; name: string; approved?: boolean; proof: string; until: number };
}
interface Accounts {
  devices: Device[];
  owner?: string;
  generation?: number;
  revision?: number;
  transfer?: { target: string; request: DeviceApproval };
  bootstrap?: string;
  joining?: { device: Device; expires: number; first?: boolean }[];
  tickets: Ticket[];
}

const now = () => Math.floor(Date.now() / 1000);
const refused = (reason: string): CloudReply => ({ type: "rejected", reason });
const credentials = "Invitation expired, used or denied.";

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

  private constructor(private vault: Vault, private data: Accounts, private prefix: string) {}

  static async load(vault: Vault, bootstrap: string, expires: number, prefix: string) {
    const data = await vault.read<Accounts>("accounts") ?? { devices: [], tickets: [] } as Accounts;
    // A deployment can replace an unclaimed bootstrap, never an owner.
    // Pre-trust registries have no owner. Discard all old invitations.
    if (!data.owner && (data.generation === undefined || data.bootstrap !== bootstrap)) {
      data.generation = 1;
      data.bootstrap = bootstrap;
      delete data.joining;
      data.tickets = Number.isSafeInteger(expires) && expires > now()
        ? [{ hash: bootstrap, expires: Math.min(expires, now() + 600), role: "client", first: true }] : [];
      await vault.put("accounts", data);
    }
    const access = new Access(vault, data, prefix);
    if (data.devices.some((d) => d.signing_key === undefined)) {
      const pair = await crypto.subtle.generateKey("X25519", false, ["deriveBits"]) as CryptoKeyPair;
      const raw = await crypto.subtle.exportKey("raw", pair.publicKey) as ArrayBuffer;
      access.upgrade = { privateKey: pair.privateKey, publicKey: hex(new Uint8Array(raw)) };
    }
    return access;
  }

  private async save(next: Accounts) {
    if (this.data.devices.length !== next.devices.length || this.data.owner !== next.owner) {
      next.revision = this.revision + 1;
    }
    await this.vault.put("accounts", next);
    this.data = next;
    if (this.upgrade && next.devices.every((d) => d.signing_key)) this.upgrade = undefined;
  }

  get revision() { return this.data.revision ?? 0; }
  get upgradeKey() { return this.initialized ? this.upgrade?.publicKey : undefined; }

  /** An existing cloud device proves possession of the original X25519
   * key before we persist its signing key. Never rebind a signed record. */
  async bind(token: string, nonce: string, frame: Extract<HubHandshake, { type: "signed" }>) {
    const binding = frame.binding;
    if (!this.initialized || !this.upgrade || !key(token) || !key(binding?.relay_hash) || !key(binding.mac)) return;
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
    const registered = this.initialized ? this.data.devices.find(matches) : undefined;
    if (registered && role && registered.role !== role) return;
    if (registered?.retryUntil && role === "machine") {
      const devices = this.data.devices.map((d) => d === registered ? { ...d, retryUntil: undefined } : d);
      await this.save({ ...this.data, devices });
    }
    if (registered || !role) return registered;
    const joining = (this.data.joining ?? []).filter((one) => one.expires > now());
    const pending = joining.find((one) => matches(one.device) && one.device.role === role);
    if (!pending || !!pending.first !== !this.data.owner || role !== "client") return;
    // Only the first invitation is accepted without an owner. Publish
    // trust when the client proves it persisted the new credential.
    await this.save({ ...this.data, owner: this.data.owner ?? pending.device.id,
      devices: [...this.data.devices, pending.device],
      joining: joining.filter((one) => one !== pending) });
    return pending.device;
  }

  get initialized() { return !!this.data.owner; }

  trusted(id: string) {
    return id === this.data.owner;
  }

  approvals(id: string): HubToClient {
    const trusted = this.trusted(id);
    const pending: DeviceApproval[] = [];
    if (trusted) {
      for (const ticket of this.data.tickets) {
        const c = ticket.challenge;
        if (c && !c.approved && c.until > now()) {
          pending.push({ challenge: c.id, name: c.name, expires: c.until, role: ticket.role, transfer: false });
        }
      }
    }
    const handoff = this.data.transfer;
    if (handoff?.target === id && handoff.request.expires > now()) pending.push(handoff.request);
    const expires = handoff?.request.expires;
    return { type: "device_approvals", trusted, pending, revision: this.revision, generation: this.data.generation ?? 1,
      transfer_until: trusted && expires && expires > now() ? expires : null };
  }

  async invite(role: DeviceRole): Promise<string> {
    if (!this.data.owner) throw new Error("pair the trusted device first");
    const tickets = this.data.tickets.filter((one) => one.expires > now());
    if (tickets.length >= 32) throw new Error("too many invitations");
    const code = "W2-" + this.prefix + "-" + random();
    tickets.push({ role, hash: await digest(code), expires: now() + 600 });
    await this.save({ ...this.data, tickets });
    return code;
  }

  async enroll(message: Extract<CloudRequest, { type: "enroll" }>, signer: string): Promise<CloudReply> {
    if (typeof message.code !== "string" || !/^W2-[a-f0-9]{32}-(?:[a-f0-9]{32}|[a-f0-9]{64})$/.test(message.code) ||
      !key(message.public_key) || !key(message.proof) || !key(message.relay_hash) ||
      typeof message.name !== "string" || !message.name.trim() || message.name.length > 100 ||
      /[\p{Cc}\p{Cf}]/u.test(message.name) || (this.initialized && this.data.devices.length >= 64)) return refused(credentials);
    const hash = await digest(message.code);
    const next = structuredClone(this.data);
    const ticket = next.tickets.find((one) => one.hash === hash && one.role === message.role && one.expires > now());
    if (!ticket || !!ticket.first !== !next.owner || (ticket.first && ticket.role !== "client")) return refused(credentials);
    const existing = ticket.challenge;
    if (existing) {
      // A retry can recover the same challenge, never replace its keys.
      return existing.signing_key === signer && existing.proof === message.proof && existing.until > now() &&
        existing.public_key === message.public_key && existing.relay_hash === message.relay_hash && existing.name === message.name
        ? { type: "challenge", challenge: existing.id } : refused(credentials);
    }
    const until = Math.min(ticket.expires, now() + 300);
    const id = await digest(JSON.stringify(["weft join v2", this.prefix, next.generation, random(32), until,
      ticket.role, message.name, message.proof, message.public_key, signer, message.relay_hash]));
    ticket.challenge = { id, proof: message.proof, name: message.name, public_key: message.public_key,
      signing_key: signer, relay_hash: message.relay_hash, until, approved: !!ticket.first };
    await this.save(next);
    return { type: "challenge", challenge: id };
  }

  async transfer(current: string, target: string): Promise<CloudReply> {
    const to = this.find(target);
    if (!this.trusted(current) || !to?.signing_key || to.role !== "client" || target === current) {
      return refused("Choose another paired client.");
    }
    const expires = now() + 300;
    const challenge = await digest(JSON.stringify(["weft transfer v1", this.prefix, this.data.generation,
      random(32), current, target, to.signing_key, expires]));
    const request: DeviceApproval = { challenge, name: this.find(current)!.name, role: "client", transfer: true, expires };
    await this.save({ ...this.data, transfer: { target, request } });
    return this.list(current);
  }

  async decide(current: string, id: string, allow: boolean): Promise<CloudReply> {
    if (!key(id) || typeof allow !== "boolean") return refused(credentials);
    const next = structuredClone(this.data);
    const handoff = next.transfer;
    if (handoff?.request.challenge === id && handoff.target === current && handoff.request.expires > now()) {
      delete next.transfer;
      if (allow) {
        next.owner = current;
        next.generation = (next.generation ?? 0) + 1;
        next.tickets = [];
        delete next.joining;
      }
    } else {
      const ticket = next.tickets.find((item) => item.challenge?.id === id);
      if (!this.trusted(current) || !ticket?.challenge || ticket.challenge.approved ||
          ticket.challenge.until <= now()) return refused(credentials);
      if (allow) ticket.challenge.approved = true;
      else next.tickets = next.tickets.filter((item) => item !== ticket);
    }
    await this.save(next);
    return this.list(current);
  }

  async verify(message: Extract<CloudRequest, { type: "verify" }>, signer: string): Promise<CloudReply> {
    const { challenge: id, verifier } = message;
    if (!key(id) || !key(verifier)) return refused(credentials);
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
    // A full pre-trust registry still needs one first client. After
    // bootstrap the owner can retire a peer before inviting more.
    if (!ticket.first && next.devices.length + next.joining.length >= 64) return refused(credentials);
    next.tickets = next.tickets.filter((item) => item !== ticket);
    const device = { id: random(), role: ticket.role, name: challenge.name, public_key: challenge.public_key,
      signing_key: signer, relay_hash: challenge.relay_hash, hash, added: now() };
    // Machine enrollment saves the identity and exits. Its first service
    // start may be days later. Only the lost-response retry window expires.
    if (ticket.role === "machine") next.devices.push({ ...device, retryUntil: now() + 600 });
    else next.joining.push({ device, first: ticket.first, expires: now() + 600 });
    await this.save(next);
    return { type: "enrolled", id: device.id, token };
  }

  list(current: string): CloudReply {
    return { type: "devices", devices: this.data.devices.map(({ id, name, role, added }) =>
      ({ id, name, role, added, current: id === current, trusted: this.trusted(id) })) };
  }

  async revoke(id: string, voluntary = false) {
    if (this.trusted(id)) throw new Error("transfer trust before leaving");
    const devices = this.data.devices.filter((one) => one.id !== id);
    if (voluntary) {
      const transfer = this.data.transfer?.target === id ? undefined : this.data.transfer;
      return this.save({ ...this.data, devices, transfer });
    }
    // Outstanding invitations may have been copied from this device.
    await this.save({ ...this.data, devices, tickets: [], joining: [], transfer: undefined,
      generation: (this.data.generation ?? 0) + 1 });
  }
}
