// Encrypted at rest. Never put a marker, prompt id, search term or message
// in a route. A client grants one exact scope for one pair of live runs.
import type { Endpoint, HubToDaemon, LinkAction, Machine, ThreadLink, ThreadRevision } from "../../app/src/proto";
import type { Vault } from "./vault";

// Uncommitted selections have a short deadline. A live notification
// belongs to one control socket. Null marks it permanently receipt-only.
export type Grant = { issuer: string; link: ThreadLink; lease?: string | null; expires?: number };
const receiptLifetime = 30 * 86400_000;

export type RouteChanges = Map<string, Set<string>>;

function mark(changes: RouteChanges, link: ThreadLink, targetOnly = false) {
  for (const id of targetOnly ? [link.to] : [link.to, link.from]) {
    if (!changes.has(id)) changes.set(id, new Set());
    changes.get(id)!.add(link.scope);
  }
}

export class References {
  private grants = new Map<string, Grant>();

  constructor(private changed: (changes: RouteChanges) => void) {}

  load(grant: Grant) {
    this.grants.set(grant.link.scope, grant);
  }

  deadline() {
    let first = Infinity;
    for (const { expires } of this.grants.values()) if (expires && expires < first) first = expires;
    return first;
  }

  async sweep(vault: Vault) {
    const now = Date.now();
    const expired = Array.from(this.grants.entries()).filter(([, g]) => g.expires && g.expires <= now);
    if (!expired.length) return;
    await vault.write(new Map(expired.map(([key]) => [key, undefined])));
    const affected: RouteChanges = new Map();
    for (const [key, { link }] of expired) {
      this.grants.delete(key);
      mark(affected, link);
    }
    this.changed(affected);
  }

  async add(vault: Vault, issuer: string, values: ThreadLink[], machines: Map<string, Machine>,
    validate: (revision: ThreadRevision, machine: string) => boolean) {
    if (!Array.isArray(values) || !values.length || values.length > 128) throw new Error("invalid selections");
    if (this.deadline() <= Date.now()) await this.sweep(vault);
    const pending = new Map<string, Grant>();
    const affected: RouteChanges = new Map();
    for (const { from, to, source, target, scope } of values) {
      const origin = machines.get(from);
      const destination = machines.get(to);
      if (from === to || !origin?.online || !origin.endpoint || !destination?.online ||
          !destination.endpoint || destination.endpoint.isolated || !validate(source, from) || !validate(target, to) ||
          typeof scope !== "string" || !/^[a-f0-9]{64}$/.test(scope)) throw new Error("unavailable thread");
      // Construct the exact stored shape, excluding unrecognized client fields.
      const revision = ({ id, run_id, archive_seen }: ThreadRevision) => ({ id, run_id, archive_seen });
      const record = { issuer, link: { from, to, source: revision(source), target: revision(target), scope } };
      const existing = this.grants.get(scope) ?? pending.get(scope);
      if (existing) {
        if (existing.issuer !== issuer || JSON.stringify(existing.link) !== JSON.stringify(record.link)) {
          throw new Error("changed selection");
        }
        continue;
      }
      pending.set(scope, { ...record, expires: Date.now() + 600_000 });
      mark(affected, record.link);
    }
    if (!pending.size) return;
    if (this.grants.size + pending.size > 4096) throw new Error("too many links");
    await vault.write(pending);
    for (const grant of pending.values()) this.load(grant);
    this.changed(affected);
  }

  async update(vault: Vault, machine: string, epoch: string, action: LinkAction, scopes: string[]) {
    if (!epoch || !Array.isArray(scopes) || !scopes.length || scopes.length > 128) return;
    const now = Date.now();
    const changes = new Map<string, Grant | undefined>();
    const affected: RouteChanges = new Map();
    for (const scope of scopes) {
      const held = this.grants.get(scope);
      if (!held || held.link.from !== machine || held.expires && held.expires <= now) continue;
      const { issuer, link, lease } = held;
      if (action === "retain" && lease === undefined && held.expires) {
        changes.set(scope, { issuer, link });
        continue;
      }
      if (action === "activate" && lease === undefined) {
        changes.set(scope, { issuer, link, lease: epoch, expires: now + receiptLifetime });
      } else if (action === "receipts" && lease === epoch) {
        changes.set(scope, { issuer, link, lease: null, expires: now + receiptLifetime });
      } else if (action === "retire") {
        changes.set(scope, undefined);
      } else continue;
      mark(affected, link, action !== "retire");
    }
    if (!changes.size) return;
    await vault.write(changes);
    for (const [key, next] of changes) {
      if (next) this.load(next);
      else this.grants.delete(key);
    }
    if (affected.size) this.changed(affected);
  }

  // Revoke in the same durable transaction as the change that invalidates
  // either endpoint. No update becomes observable before that commit.
  retire(writes: Map<string, unknown>, threads: Set<string>, isolated: Set<string>, device?: string) {
    const revoked: string[] = [];
    const affected: RouteChanges = new Map();
    if (threads.size || isolated.size || device) {
      for (const [key, { issuer, link }] of this.grants) {
        if (device !== issuer && device !== link.from && device !== link.to && !isolated.has(link.to) &&
            !threads.has(link.source.id) && !threads.has(link.target.id)) continue;
        writes.set(key, undefined);
        revoked.push(key);
        mark(affected, link);
      }
    }
    return () => {
      for (const key of revoked) this.grants.delete(key);
      if (affected.size) this.changed(affected);
    };
  }

  allows(from: string, to: string) {
    const now = Date.now();
    for (const { link, expires } of this.grants.values()) {
      if (link.from === from && link.to === to && (!expires || expires > now)) return true;
    }
    return false;
  }

  neighbors(id: string) {
    const others = new Set<string>();
    for (const { link } of this.grants.values()) {
      if (link.from === id) others.add(link.to);
      if (link.to === id) others.add(link.from);
    }
    return others;
  }

  routes(id: string, machines: Map<string, Machine>, epoch: (source: string) => string | undefined,
    changed?: Set<string>): HubToDaemon {
    const links: ThreadLink[] = [];
    const active: string[] = [];
    const endpoints: Record<string, Endpoint> = {};
    const online = machines.get(id)?.online;
    const revoked: string[] = [];
    const now = Date.now();
    for (const key of changed ?? this.grants.keys()) {
      const grant = this.grants.get(key);
      if (!grant || !online || grant.expires && grant.expires <= now) {
        if (changed) revoked.push(key);
        continue;
      }
      const { link, lease } = grant;
      if (id !== link.from && id !== link.to) continue;
      const other = id === link.from ? link.to : link.from;
      const machine = machines.get(other);
      if (!machine?.online || !machine.endpoint || machines.get(link.to)?.endpoint?.isolated) {
        if (changed) revoked.push(key);
        continue;
      }
      if (id === link.to && lease && epoch(link.from) === lease) active.push(link.scope);
      links.push(link);
      endpoints[other] = machine.endpoint;
    }
    return { type: "thread_routes", full: !changed, revoked, links, endpoints, active };
  }
}
