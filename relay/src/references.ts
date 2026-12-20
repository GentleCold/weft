// Encrypted at rest. Never put a marker, prompt id, search term or message
// in a route. A client grants one exact scope for one pair of live runs.
import type { Endpoint, HubToDaemon, LinkAction, Machine, ThreadLink, ThreadRevision } from "../../app/src/proto";
import type { Vault } from "./vault";

// An uncommitted selection expires. Only the source writer can activate
// the exact whole-thread scope after the prompt has entered the transcript.
export type Grant = { issuer: string; link: ThreadLink; active?: boolean; archivedFrom?: "child" | "mention"; expires?: number };

export type RouteChanges = Map<string, Set<string>>;

function mark(changes: RouteChanges, link: ThreadLink) {
  for (const id of [link.to, link.from]) {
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

  get full() {
    return this.grants.size >= 4096;
  }

  // Publish the parent link atomically with a new local registration.
  child(writes: Map<string, unknown>, link: ThreadLink) {
    if (this.full || this.grants.has(link.scope)) throw new Error("too many links");
    const grant = { issuer: link.from, link, active: true };
    writes.set(link.scope, grant);
    return () => {
      this.load(grant);
      const affected: RouteChanges = new Map();
      mark(affected, link);
      this.changed(affected);
    };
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
    validate: (revision: ThreadRevision, machine: string, readOnly?: boolean) => boolean) {
    if (!Array.isArray(values) || !values.length || values.length > 128) throw new Error("invalid selections");
    if (this.deadline() <= Date.now()) await this.sweep(vault);
    const pending = new Map<string, Grant>();
    const affected: RouteChanges = new Map();
    for (const { from, to, source, target, scope, collaborate } of values) {
      const origin = machines.get(from);
      const destination = machines.get(to);
      if (source.id === target.id ||
          !origin?.online || !origin.endpoint || !destination?.online ||
          !destination.endpoint || (from !== to && destination.endpoint.isolated) ||
          !validate(source, from) || !validate(target, to, collaborate !== true) ||
          typeof scope !== "string" || !/^[a-f0-9]{64}$/.test(scope)) throw new Error("unavailable thread");
      // Construct the exact stored shape, excluding unrecognized client fields.
      const revision = ({ id, run_id, archive_seen }: ThreadRevision) => ({ id, run_id, archive_seen });
      const record = { issuer, link: {
        from, to, source: revision(source), target: revision(target), scope, collaborate: collaborate === true,
      } };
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

  async update(vault: Vault, machine: string, action: LinkAction, scopes: string[]) {
    if (!Array.isArray(scopes) || !scopes.length || scopes.length > 128) return;
    const now = Date.now();
    const changes = new Map<string, Grant | undefined>();
    const affected: RouteChanges = new Map();
    for (const scope of scopes) {
      const held = this.grants.get(scope);
      if (!held || held.link.from !== machine || held.expires && held.expires <= now) continue;
      const { issuer, link } = held;
      if (action === "retire") changes.set(scope, undefined);
      else if (action === "activate" && link.collaborate && !held.active) {
        changes.set(scope, { issuer, link, active: true });
      } else if ((action === "retain" || action === "activate") && held.expires && !held.active) {
        changes.set(scope, { issuer, link });
        continue;
      } else continue;
      mark(affected, link);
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
  retire(writes: Map<string, unknown>, threads: Set<string>, isolated: Set<string>, device?: string,
    archives?: Map<string, ThreadRevision>) {
    const changes = new Map<string, Grant | undefined>();
    const affected: RouteChanges = new Map();
    if (threads.size || isolated.size || device) {
      for (const [key, { issuer, link, active }] of this.grants) {
        const revoked = device === issuer || device === link.from || device === link.to ||
          link.from !== link.to && (isolated.has(link.to) || isolated.has(link.from)) || threads.has(link.source.id);
        if (!revoked && !threads.has(link.target.id)) continue;
        // An archived child retains no read or collaboration route. Only
        // the original parent may still request its permanent deletion.
        const target = archives?.get(link.target.id);
        const next: Grant | undefined = !revoked && active && link.collaborate && target &&
          target.run_id === link.target.run_id && target.archive_seen > link.target.archive_seen
          ? { issuer, active: true, archivedFrom: issuer === link.from ? "child" : "mention",
              link: { ...link, target, collaborate: false } }
          : undefined;
        writes.set(key, next);
        changes.set(key, next);
        mark(affected, link);
      }
    }
    return () => {
      for (const [key, grant] of changes) {
        if (grant) this.load(grant);
        else this.grants.delete(key);
      }
      if (affected.size) this.changed(affected);
    };
  }

  // Reverse routes, retained drafts and uncommitted selections never qualify.
  deletion(scope: string, machine: string, source: ThreadRevision, target: ThreadRevision) {
    const grant = this.grants.get(scope);
    const same = (a: ThreadRevision, b: ThreadRevision) =>
      a.id === b.id && a.run_id === b.run_id && a.archive_seen === b.archive_seen;
    if (grant?.active && (grant.link.collaborate || grant.archivedFrom) && grant.link.from === machine &&
        same(grant.link.source, source) && same(grant.link.target, target)) return grant.link;
  }

  allows(from: string, to: string) {
    const now = Date.now();
    if (from === to) return false;
    for (const { link, expires, active, archivedFrom } of this.grants.values()) {
      if (archivedFrom === "child" || expires && expires <= now) continue;
      if (link.from === from && link.to === to ||
          active && link.collaborate && link.to === from && link.from === to) return true;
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

  // An isolated origin may observe its chosen peers, never vice versa.
  listeners(thread: string, machines: Map<string, Machine>) {
    const ids = new Set<string>();
    for (const { active, link } of this.grants.values()) {
      if (!active || !link.collaborate) continue;
      const { from, to, source, target } = link;
      const a = machines.get(from), b = machines.get(to);
      if (!a?.online || !b?.online || from !== to && b.endpoint?.isolated) continue;
      if (target.id === thread) ids.add(from);
      if (source.id === thread && (from === to || !a.endpoint?.isolated)) ids.add(to);
    }
    return ids;
  }

  routes(id: string, machines: Map<string, Machine>, changed?: Set<string>): Extract<HubToDaemon, { type: "thread_routes" }> {
    const links: ThreadLink[] = [], purge: ThreadLink[] = [];
    const active: string[] = [];
    const endpoints: Record<string, Endpoint> = {};
    const online = machines.get(id)?.online;
    const revoked: string[] = [];
    const now = Date.now();
    for (const key of changed ?? this.grants.keys()) {
      // A partial update must also withdraw a previously advertised inverse.
      const grant = this.grants.get(key);
      if (!grant || !online || grant.expires && grant.expires <= now) {
        if (changed) revoked.push(key, "r" + key);
        continue;
      }
      const { link } = grant;
      if (id !== link.from && id !== link.to) continue;
      const other = id === link.from ? link.to : link.from;
      const machine = machines.get(other);
      if (!machine?.online || !machine.endpoint ||
          (link.from !== link.to && machines.get(link.to)?.endpoint?.isolated)) {
        if (changed) revoked.push(key, "r" + key);
        continue;
      }
      if (id === link.from && grant.archivedFrom) purge.push(link);
      if (grant.archivedFrom === "child") {
        if (changed) revoked.push(key, "r" + key);
        continue;
      }
      links.push(link);
      if (other !== id) endpoints[other] = machine.endpoint;
      if (!grant.active || !link.collaborate) {
        if (changed && other !== id) revoked.push("r" + key);
        continue;
      }
      active.push(key);
      if (other !== id && !machines.get(link.from)?.endpoint?.isolated) {
        const scope = "r" + key;
        links.push({ from: link.to, to: link.from, source: link.target, target: link.source,
          scope, collaborate: true });
        active.push(scope);
      } else if (changed && other !== id) revoked.push("r" + key);
    }
    return { type: "thread_routes", full: !changed, revoked, links, endpoints, active, purge };
  }
}
