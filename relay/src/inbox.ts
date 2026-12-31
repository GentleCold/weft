import type { ClientToHub, HubToClient, SharedMessage, SharingClient } from "../../app/src/proto";
import { UPLOAD_LIMIT } from "../../app/src/proto/constants";
import { SHARED_BODY, SHARED_PART, sharedProof } from "../../app/src/lib/sharedEnvelope";
import { verifySignature } from "./access";
import type { Vault } from "./vault";

export type InboxAction = Extract<ClientToHub, {
  type: "list_shared" | "post_shared" | "upload_shared" | "read_shared" | "delete_shared";
}>;

type Entry = { message: SharedMessage; received: number; deadline?: number };
const index = "inbox-list";
const block = (id: string, part: number) => "inbox-" + id + "-" + part;
const addressed = (m: SharedMessage, key: string) => m.keys.some(([recipient]) => key === recipient);
export const binary = (value: unknown, max: number) => typeof value === "string" && value.length > 0 &&
  value.length <= Math.ceil(max / 3) * 4 && value.length % 4 === 0 && !/[^A-Za-z0-9+/=]/.test(value);
export const sameClients = (m: SharedMessage, clients: SharingClient[]) =>
  Array.isArray(m.keys) && m.keys.length === clients.length &&
  m.keys.every((row, i) => Array.isArray(row) && row.length === 2 && row[0] === clients[i].public_key &&
    binary(row[1], 48) && row[1].length === 64);

function discard(entry: Entry, writes: Map<string, unknown>) {
  for (let i = 0; i < entry.received; i++) writes.set(block(entry.message.id, i), undefined);
}

// Called only by the Hub's serialized client handler. Keep staged
// ciphertext out of listings until the last block commits.
export class Inbox {
  private rows?: Entry[];
  constructor(private vault: Vault, private hub: string) {}

  private async load() {
    return this.rows ??= await this.vault.read<Entry[]>(index) ?? [];
  }

  private async save(rows: Entry[], writes: Map<string, unknown>) {
    writes.set(index, rows);
    await this.vault.write(writes);
    this.rows = rows;
  }

  async sweep(clients: SharingClient[]) {
    const writes = new Map<string, unknown>();
    const rows = await this.load();
    const kept = rows.filter(entry => {
      if (entry.deadline ? entry.deadline > Date.now() && sameClients(entry.message, clients) :
        clients.some(c => addressed(entry.message, c.public_key))) return true;
      discard(entry, writes);
      return false;
    });
    if (kept.length !== rows.length) await this.save(kept, writes);
  }

  deadline() {
    return Math.min(...(this.rows ?? []).map(row => row.deadline ?? Infinity));
  }

  async handle(
    action: InboxAction, signer: string, clients: SharingClient[], changed: () => void,
  ): Promise<HubToClient> {
    const { request_id } = action;
    const result = (error: string | null = "changed"): HubToClient => ({ type: "config_saved", request_id, error });
    const me = clients.find(c => c.signing_key === signer);
    if (!me) return result();
    if (action.type === "list_shared" || action.type === "post_shared") await this.sweep(clients);
    const rows = await this.load();
    const visible = (row: Entry) => !row.deadline && addressed(row.message, me.public_key);
    if (action.type === "list_shared") {
      return { type: "shared_inbox", request_id, clients, messages: rows.filter(visible).map(row => row.message) };
    }
    const id = action.type === "post_shared" ? action.message?.id : action.id;
    if (typeof id !== "string" || !/^[a-f0-9]{32}$/.test(id)) return result();
    const found = rows.find(row => row.message.id === id);
    const writes = new Map<string, unknown>();
    let next: Entry[];
    let publish = false;
    if (action.type === "post_shared") {
      const { sender, ephemeral, keys, body, parts, signature } = action.message;
      const message = { id, sender, ephemeral, keys, body, parts, signature };
      if (sender !== signer || typeof ephemeral !== "string" || !/^[a-f0-9]{64}$/.test(ephemeral) ||
          !sameClients(message, clients) || !binary(body, SHARED_BODY + 16) || !Number.isInteger(parts) ||
          parts < 0 || parts > UPLOAD_LIMIT / SHARED_PART ||
          !await verifySignature(sender, signature, sharedProof(this.hub, message))) return result();
      if (found) return result(found.message.signature === signature && !found.deadline ? null : "changed");
      // A fresh attempt replaces only this sender's incomplete upload.
      next = rows.filter(row => {
        if (!parts || !row.deadline || row.message.sender !== signer) return true;
        discard(row, writes);
        return false;
      });
      if (next.length >= 32 || next.reduce((sum, row) => sum + row.message.parts, parts) > 80) return result("full");
      publish = parts === 0;
      next.push({ message, received: 0, deadline: publish ? undefined : Date.now() + 900_000 });
    } else if (action.type === "upload_shared") {
      const { part, data } = action;
      if (!found?.deadline || found.deadline <= Date.now() || found.message.sender !== signer ||
          !sameClients(found.message, clients) || part !== found.received || !binary(data, SHARED_PART + 16)) {
        return result();
      }
      const received = part + 1;
      publish = received === found.message.parts;
      writes.set(block(id, part), data);
      next = rows.filter(row => row !== found);
      next.push({ message: found.message, received, deadline: publish ? undefined : found.deadline });
    } else if (action.type === "read_shared") {
      const { part } = action;
      const valid = found && visible(found) && Number.isInteger(part) && part >= 0 && part < found.received;
      const data = valid ? await this.vault.read<string>(block(id, part)) : undefined;
      return { type: "shared_part", request_id, data: data ?? null };
    } else {
      if (!found || !visible(found)) return result();
      discard(found, writes);
      next = rows.filter(row => row !== found);
      publish = true;
    }
    await this.save(next, writes);
    if (publish) changed();
    return result(null);
  }
}
