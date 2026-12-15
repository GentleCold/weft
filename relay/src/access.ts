import type { CloudReply, CloudRequest, DeviceInfo, DeviceRole } from "../../app/src/proto";
import { digest, random, type Vault } from "./vault";

type Device = Omit<DeviceInfo, "current"> & { public_key: string; hash: string };
interface Ticket {
  hash: string;
  expires: number;
  role: DeviceRole;
  challenge?: { id: string; public_key: string; name: string; hash: string; until: number; tries: number };
}
interface Accounts {
  devices: Device[];
  bootstrap?: string;
  joining?: { device: Device; expires: number }[];
  tickets: Ticket[];
  mailed: number[];
}

const now = () => Math.floor(Date.now() / 1000);
const refused = (reason: string): CloudReply => ({ type: "refused", reason });
const credentials = "Check the invitation, code and expiry time.";

/** Calls that change the registry are serialized by the owning object.
 *  Only a fingerprint of the first invitation is deployed with the Worker. */
export class Access {
  private constructor(private vault: Vault, private data: Accounts) {}

  static async load(vault: Vault, bootstrap: string, expires: number) {
    const data = await vault.read<Accounts>("accounts") ?? { devices: [], tickets: [], mailed: [] } as Accounts;
    // A cold start must never revive a spent or expired invitation. Before
    // the first device joins, a new bootstrap hash can replace the old one.
    if (!data.devices.length && data.bootstrap !== bootstrap) {
      data.bootstrap = bootstrap;
      delete data.joining;
      data.tickets = Number.isSafeInteger(expires) && expires > now()
        ? [{ hash: bootstrap, expires: Math.min(expires, now() + 600), role: "client" }] : [];
      await vault.put("accounts", data);
    }
    return new Access(vault, data);
  }

  private async save(next: Accounts) {
    await this.vault.put("accounts", next);
    this.data = next;
  }

  find(id?: string) {
    return this.data.devices.find((device) => device.id === id);
  }

  clients() {
    return this.data.devices.filter((one) => one.role === "client").map((one) => one.public_key);
  }

  async authenticate(token: string, firstHello = false) {
    if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) return;
    const hash = await digest(token);
    const registered = this.data.devices.find((device) => device.hash === hash);
    if (registered || !firstHello) return registered;
    const joining = (this.data.joining ?? []).filter((one) => one.expires > now());
    const pending = joining.find((one) => one.device.hash === hash);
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

  async enroll(message: Extract<CloudRequest, { type: "enroll" }>, deliver: (otp: string) => void): Promise<CloudReply> {
    if (typeof message.code !== "string" || typeof message.public_key !== "string" || !/^W1-[a-f0-9]{32}$/.test(message.code) || !/^[0-9a-f]{64}$/.test(message.public_key) ||
      typeof message.name !== "string" || message.name.length > 100 || this.data.devices.length >= 64) {
      return refused(credentials);
    }
    const hash = await digest(message.code);
    const next = structuredClone(this.data);
    const ticket = next.tickets.find((one) => one.hash === hash && one.role === message.role && one.expires > now());
    if (!ticket) return refused(credentials);
    next.mailed = next.mailed.filter((time) => time > now() - 3600);
    if (next.mailed.length >= 12 || (ticket.challenge?.until ?? 0) > now() + 240) {
      return refused("Please wait before requesting another code.");
    }
    const otp = String(crypto.getRandomValues(new Uint32Array(1))[0] % 100000000).padStart(8, "0");
    const id = random();
    ticket.challenge = { id, name: message.name, public_key: message.public_key, hash: await digest(id + otp),
      until: now() + 300, tries: 5 };
    next.mailed.push(now());
    await this.save(next);
    deliver(otp);
    return { type: "challenge", challenge: id };
  }

  async verify(message: Extract<CloudRequest, { type: "verify" }>): Promise<CloudReply> {
    if (typeof message.challenge !== "string" || typeof message.otp !== "string") return refused(credentials);
    const next = structuredClone(this.data);
    const ticket = next.tickets.find((item) => item.challenge?.id === message.challenge && item.expires > now());
    const challenge = ticket?.challenge;
    if (!ticket || !challenge || challenge.tries <= 0 || challenge.until <= now() || !/^\d{8}$/.test(message.otp)) {
      return refused(credentials);
    }
    if (await digest(challenge.id + message.otp) !== challenge.hash) {
      challenge.tries--;
      await this.save(next);
      return refused(credentials);
    }
    const token = random(32);
    const id = random();
    next.joining = next.joining?.filter((one) => one.expires > now()) ?? [];
    if (next.devices.length + next.joining.length >= 64) return refused(credentials);
    next.tickets = next.tickets.filter((item) => item !== ticket);
    const device = { id, role: ticket.role, name: challenge.name, public_key: challenge.public_key,
      hash: await digest(token), added: now() };
    // A browser that could not persist its credential is not a second
    // administrator. Count it only once it authenticates after saving.
    if (ticket.role === "client") next.joining.push({ device, expires: now() + 600 });
    else next.devices.push(device);
    await this.save(next);
    return { type: "enrolled", id, token };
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
