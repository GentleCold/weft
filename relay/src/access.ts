import type { CloudReply, CloudRequest, DeviceApproval, DeviceInfo, DeviceRole, HubHandshake, HubToClient } from "../../app/src/proto";
import { PROTOCOL_VERSION } from "../../app/src/proto/constants";
import { bytes, digest, hex, random, type Vault } from "./vault";

type Keys = { public_key: string; signing_key: string; relay_hash: string };
type Device = Omit<DeviceInfo, "current" | "trusted" | "pending_until"> & Keys & { hash: string; initiallyIsolated?: boolean };
interface Ticket {
  hash: string;
  expires: number;
  role: DeviceRole;
  first?: boolean;
  isolated?: boolean;
  challenge?: Keys & {
    id: string; name: string; proof: string; until: number;
    approved?: { id: string; added: number }; isolated?: boolean;
  };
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

const registeredKeys = (device: Device) => key(device.hash) && key(device.signing_key) &&
  key(device.public_key) && key(device.relay_hash);

/** Verify the exact bytes before parsing. Access separately checks that
 * the signer is the device registered for this token or pending approval. */
export async function verifyProof(frame: HubHandshake, nonce: string): Promise<boolean> {
  return frame.type === "signed" && typeof frame.body === "string" &&
    verifySignature(frame.signing_key, frame.signature, "weft hub proof v1\n" + nonce + "\n" + frame.body);
}

export async function verifySignature(signingKey: string, signature: string, message: string) {
  if (!key(signingKey) || typeof signature !== "string" || !/^[0-9a-f]{128}$/.test(signature)) return false;
  const publicKey = await crypto.subtle.importKey("raw", bytes(signingKey), "Ed25519", false, ["verify"]);
  const raw = Uint8Array.from(signature.match(/../g)!, (byte) => parseInt(byte, 16));
  return crypto.subtle.verify("Ed25519", publicKey, raw, new TextEncoder().encode(message));
}

function enrolling(data: Accounts) {
  return data.joining?.some((one) => one.first && one.expires > now()) ||
    data.tickets.some((one) => one.first && one.challenge && one.challenge.until > now());
}

/** Calls that change the registry are serialized by the owning object.
 *  Only a fingerprint of the first invitation is deployed with the Worker. */
export class Access {
  private constructor(private vault: Vault, private data: Accounts, private prefix: string) {}

  static async load(vault: Vault, bootstrap: string, expires: number, prefix: string) {
    const data = await vault.read<Accounts>("accounts") ?? { devices: [], tickets: [] } as Accounts;
    // An incomplete registration is not a revocation. Stop before
    // catalog reconciliation could detach a machine and retire its links.
    if (!data.devices.every(registeredKeys)) throw new Error("Incomplete Hub device registration.");
    // A deployment can replace an unclaimed bootstrap, never an owner.
    if (!data.owner && data.bootstrap !== bootstrap && !enrolling(data)) {
      data.generation = 1;
      data.bootstrap = bootstrap;
      delete data.joining;
      data.tickets = Number.isSafeInteger(expires) && expires > now()
        ? [{ hash: bootstrap, expires: Math.min(expires, now() + 600), role: "client", first: true }] : [];
      await vault.put("accounts", data);
    }
    return new Access(vault, data, prefix);
  }

  private async save(next: Accounts, writes = new Map<string, unknown>()) {
    if (this.data.devices.length !== next.devices.length || this.data.owner !== next.owner ||
        this.data.joining?.length !== next.joining?.length) {
      next.revision = this.revision + 1;
    }
    writes.set("accounts", next);
    await this.vault.write(writes);
    this.data = next;
  }

  get revision() { return this.data.revision ?? 0; }

  // An approval is revocable from the moment it is granted, even before
  // the invitee has verified its code or persisted the device credential.
  private pending(): DeviceInfo[] {
    const pending: DeviceInfo[] = [];
    for (const { role, challenge } of this.data.tickets) {
      if (!challenge?.approved?.id || challenge.until <= now()) continue;
      pending.push({ ...challenge.approved, role, name: challenge.name, current: false,
        trusted: false, pending_until: challenge.until });
    }
    for (const { device: { id, role, name, added }, expires } of this.data.joining ?? []) {
      if (expires > now()) pending.push({ id, role, name, added, current: false, trusted: false, pending_until: expires });
    }
    return pending;
  }

  listed(id: string) {
    return this.data.devices.some((device) => device.id === id) || this.pending().some((device) => device.id === id);
  }

  find(id?: string) {
    return this.data.devices.find((device) => device.id === id && registeredKeys(device));
  }

  clients() {
    return this.data.devices.filter((one) => one.role === "client" && registeredKeys(one)).map((one) => one.public_key);
  }

  sharingClients() {
    return this.data.devices.filter(one => one.role === "client" && registeredKeys(one))
      .map(({ name, public_key, signing_key }) => ({ name, public_key, signing_key }));
  }

  // Bind the proof to this deployment. A proxy can forward the signed
  // request, but cannot choose the hostname in the response.
  async verifyDomain(nonce: string, signer: string, domain?: string): Promise<CloudReply> {
    const device = this.data.devices.find((one) => one.signing_key === signer && registeredKeys(one));
    if (!domain || !this.initialized || !device || !key(nonce)) return refused("check device and domain");
    const utf8 = new TextEncoder();
    const secret = utf8.encode(device.hash + "\n" + device.relay_hash);
    const mac = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const input = utf8.encode(`weft worker domain v1\nwss://${domain}/${this.prefix}\n${nonce}`);
    return { type: "domain_proof", proof: hex(new Uint8Array(await crypto.subtle.sign("HMAC", mac, input))) };
  }

  async authenticate(token: string, signer: string, role?: DeviceRole, machine?: string) {
    if (!key(token)) return;
    const hash = await digest(token);
    const matches = (device: Device) => device.hash === hash && device.signing_key === signer && registeredKeys(device) &&
      (!role || device.role === role) && (role !== "machine" || device.id === machine);
    const registered = this.initialized ? this.data.devices.find(matches) : undefined;
    if (registered || !role) return registered;
    const joining = (this.data.joining ?? []).filter((one) => one.expires > now());
    const pending = joining.find((one) => matches(one.device));
    if (!pending || !!pending.first !== !this.data.owner || (pending.first && role !== "client")) return;
    // Only a signed hello or a machine's signed persistence acknowledgement
    // can commit a pending enrollment. A failed local write leaves no grant.
    await this.save({ ...this.data, owner: this.data.owner ?? pending.device.id,
      devices: [...this.data.devices, pending.device],
      joining: joining.filter((one) => one !== pending) });
    return pending.device;
  }

  async cancelJoining(token: string, signer: string) {
    if (!key(token) || !this.data.joining?.length) return;
    const hash = await digest(token);
    const joining = this.data.joining.filter(({ device }) => device.hash !== hash || device.signing_key !== signer);
    if (joining.length !== this.data.joining.length) await this.save({ ...this.data, joining });
  }

  get initialized() { return !!this.data.owner; }

  bootstrapStatus(hash: string) {
    if (this.initialized) return "claimed";
    if (enrolling(this.data)) return "pending";
    return this.data.tickets.some((one) => one.first && !one.challenge && one.expires > now() && one.hash === hash)
      ? "ready" : "available";
  }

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
          pending.push({ challenge: c.id, name: c.name, expires: c.until, role: ticket.role, transfer: false, isolated: !!ticket.isolated });
        }
      }
    }
    const handoff = this.data.transfer;
    if (handoff?.target === id && handoff.request.expires > now()) pending.push(handoff.request);
    const expires = handoff?.request.expires;
    return { type: "device_approvals", trusted, pending, revision: this.revision, generation: this.data.generation ?? 1,
      transfer_until: trusted && expires && expires > now() ? expires : null };
  }

  async invite(role: DeviceRole, isolated = false): Promise<string> {
    if (typeof isolated !== "boolean" || (isolated && role !== "machine")) throw new Error("invalid isolation");
    if (!this.data.owner) throw new Error("pair the trusted device first");
    const tickets = this.data.tickets.filter((one) => one.expires > now());
    if (tickets.length >= 32) throw new Error("too many invitations");
    const code = "W2-" + this.prefix + "-" + random();
    tickets.push({ role, isolated, hash: await digest(code), expires: now() + 600 });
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
        ? { type: "challenge", protocol: PROTOCOL_VERSION, challenge: existing.id } : refused(credentials);
    }
    const until = Math.min(ticket.expires, now() + 300);
    const id = await digest(JSON.stringify(["weft join v2", this.prefix, next.generation, random(32), until,
      ticket.role, message.name, message.proof, message.public_key, signer, message.relay_hash]));
    ticket.challenge = { id, proof: message.proof, name: message.name, public_key: message.public_key,
      signing_key: signer, relay_hash: message.relay_hash, until,
      approved: ticket.first ? { id: random(), added: now() } : undefined };
    await this.save(next);
    return { type: "challenge", protocol: PROTOCOL_VERSION, challenge: id };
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

  async decide(current: string, id: string, allow: boolean, isolated = false): Promise<CloudReply> {
    if (!key(id) || typeof allow !== "boolean" || typeof isolated !== "boolean") return refused(credentials);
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
      if (allow) {
        ticket.challenge.approved = { id: random(), added: now() };
        next.revision = this.revision + 1;
        ticket.challenge.isolated = ticket.role === "machine" && (ticket.isolated === true || isolated);
      } else next.tickets = next.tickets.filter((item) => item !== ticket);
    }
    await this.save(next);
    return this.list(current);
  }

  async verify(message: Extract<CloudRequest, { type: "verify" }>, signer: string): Promise<CloudReply> {
    const { challenge: id, verifier } = message;
    if (!key(id) || !key(verifier)) return refused(credentials);
    // A lost reply can be retried until the device confirms persistence.
    const token = await digest("weft approval v1\n" + id + "\n" + verifier);
    const hash = await digest(token);
    const pending = this.data.joining?.find((entry) => entry.device.hash === hash && entry.expires > now());
    if (pending?.device.signing_key === signer) return { type: "enrolled", protocol: PROTOCOL_VERSION, id: pending.device.id, token };
    const next = structuredClone(this.data);
    const ticket = next.tickets.find((item) => item.challenge?.id === id && item.expires > now());
    const challenge = ticket?.challenge;
    if (!ticket || challenge?.signing_key !== signer || challenge.until <= now() || await digest(verifier) !== challenge.proof) {
      return refused(credentials);
    }
    if (!challenge.approved?.id) return { type: "challenge", protocol: PROTOCOL_VERSION, challenge: id };
    next.joining = next.joining?.filter((one) => one.expires > now()) ?? [];
    if (!ticket.first && next.devices.length + next.joining.length >= 64) return refused(credentials);
    next.tickets = next.tickets.filter((item) => item !== ticket);
    const device = { id: challenge.approved.id, role: ticket.role, name: challenge.name, public_key: challenge.public_key,
      signing_key: signer, relay_hash: challenge.relay_hash, hash, added: now(), initiallyIsolated: challenge.isolated };
    next.joining.push({ device, first: ticket.first, expires: now() + 600 });
    next.revision = this.revision + 1;
    await this.save(next);
    return { type: "enrolled", protocol: PROTOCOL_VERSION, id: device.id, token };
  }

  list(current: string): CloudReply {
    const devices: DeviceInfo[] = this.data.devices.map(({ id, name, role, added }) =>
      ({ id, name, role, added, current: id === current, trusted: this.trusted(id), pending_until: null }));
    if (this.trusted(current)) devices.push(...this.pending());
    return { type: "devices", devices };
  }

  async revoke(id: string, changes: Map<string, unknown>, leaving = false) {
    if (this.trusted(id)) throw new Error("transfer trust before leaving");
    const devices = this.data.devices.filter((one) => one.id !== id);
    if (leaving) {
      const transfer = this.data.transfer?.target === id ? undefined : this.data.transfer;
      return this.save({ ...this.data, devices, transfer }, changes);
    }
    // Outstanding invitations may have been copied from this device.
    await this.save({ ...this.data, devices, tickets: [], joining: [], transfer: undefined,
      generation: (this.data.generation ?? 0) + 1, revision: this.revision + 1 }, changes);
  }
}
