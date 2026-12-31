// The personal Worker hosts one encrypted Hub and the relay.
import { DurableObject } from "cloudflare:workers";
import qr from "qrcode-generator";
import type {
  ClientToHub, CloudReply, CloudRequest, DaemonToHub, HubHandshake, HubToClient, HubToDaemon, Release, Session, ThreadRevision,
} from "../../app/src/proto";
import { PROTOCOL_VERSION } from "../../app/src/proto/constants";
import { Access, verifyProof, verifySignature } from "./access";
import { Catalog, retired, type Hello, type Preparation } from "./catalog";
import { Games } from "./games";
import { Inbox } from "./inbox";
import { relayRequest, Room } from "./index";
import type { RouteChanges } from "./references";
import { checkRelease } from "./release";
import { digest, random, Vault } from "./vault";

export { Room };

interface Env {
  HUB_PREFIX: string;
  WEFT_DOMAIN?: string;
  WEFT_DEPLOYMENT?: string;
  ROOMS: DurableObjectNamespace<Room>;
  HUB: DurableObjectNamespace<CloudHub>;
  HUB_KEY: string;
  BOOTSTRAP_HASH: string;
  BOOTSTRAP_EXPIRES: string;
  WEFT_VERSION: string;
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (!local && url.protocol !== "https:") {
      return new Response(null, { status: 403 });
    }
    const prefix = "/" + env.HUB_PREFIX + "/";
    if (!/^[0-9a-f]{32}$/.test(env.HUB_PREFIX) || !url.pathname.startsWith(prefix) ||
        (env.WEFT_DOMAIN ? url.hostname !== env.WEFT_DOMAIN : !local)) return new Response(null, { status: 404 });
    const pathname = url.pathname.slice(prefix.length - 1);
    const hub = () => env.HUB.getByName("private");
    const route = relayRequest(request, pathname);
    if (!route && pathname !== "/weft/v1") return new Response("not found", { status: 404 });
    if (!/^[0-9a-f]{64}$/.test(env.HUB_KEY) || !/^[0-9a-f]{64}$/.test(env.BOOTSTRAP_HASH) ||
        !/^[0-9]+$/.test(env.BOOTSTRAP_EXPIRES)) return new Response("configure the hub first", { status: 503 });
    if (request.method !== "GET" || request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      const headers = new Headers({ "X-Weft-Deployment": env.WEFT_DEPLOYMENT ?? "local", "Cache-Control": "no-store" });
      const probe = request.headers.get("X-Weft-Invitation");
      if (!route && probe && (probe === "check" || /^[0-9a-f]{64}$/.test(probe))) {
        headers.set("X-Weft-Invitation", await hub().bootstrapStatus(probe));
      }
      return new Response("WebSocket required", { status: 426, headers });
    }
    if (!route) return hub().fetch(request);
    const { key, room, verb, name, browser } = route;
    const status = key && /^[a-f0-9]{64}$/.test(key)
      ? await hub().relayStatus(await digest(key), room, verb, name) : 403;
    if (status === 404) return new Response("that node is not listening\n", { status });
    if (status !== 101) return new Response("device or route not authorized", { status: 403 });
    const headers = new Headers({ Upgrade: "websocket" });
    if (browser) headers.set("Sec-WebSocket-Protocol", "weft");
    return env.ROOMS.getByName(room).fetch("https://internal" + pathname, { headers });
  },
} satisfies ExportedHandler<Env>;

type Archive = Extract<ClientToHub, { type: "archive_session" | "delete_archived" }>;
type Deletion = Extract<DaemonToHub, { type: "delete_thread" }>;
interface Pause {
  daemon: WebSocket;
  client: WebSocket;
  change: Archive;
  deletion?: Deletion;
  confirming?: boolean;
  timer: ReturnType<typeof setTimeout>;
}

interface Waiting {
  machine: string;
  session: Session;
  previous?: string;
  existing?: boolean | ThreadRevision;
  locationOnly?: boolean;
  switchThrough?: number;
  expires: number;
  timer?: ReturnType<typeof setTimeout>;
  reply?: { client: WebSocket; request: string };
}

function send(socket: WebSocket, message: HubToClient | HubToDaemon | CloudReply | HubHandshake) {
  if (socket.readyState !== WebSocket.OPEN) return;
  try {
    socket.send(JSON.stringify(message));
  } catch {
    // One broken peer must not prevent grant withdrawal on the others.
    socket.close(1011, "delivery failed");
  }
}

function reject(socket: WebSocket, reason: string, release: Release | null = null) {
  send(socket, { type: "rejected", reason, release });
  socket.close(1008, "rejected");
}

function connection(socket: WebSocket): string | undefined {
  const state = socket.deserializeAttachment();
  return state?.signed === true && state.protocol === PROTOCOL_VERSION ? state.id : undefined;
}

export class CloudHub extends DurableObject<Env> {
  private readonly vault: Vault;
  private hubId!: string;
  private access!: Access;
  private catalog!: Catalog;
  private games!: Games;
  private inbox!: Inbox;
  private waiting = new Map<string, Waiting>();
  private pauses = new Map<string, Pause>();
  private registrations = new Map<string, { since: number; count: number }>();
  private serial = Promise.resolve();
  private readonly check: ReturnType<typeof checkRelease>;
  private notices = new Map<string, ReturnType<typeof setTimeout>>();
  private deadlines = new Map<WebSocket, ReturnType<typeof setTimeout>>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}'));
    const vault = this.vault = new Vault(ctx.storage, env.HUB_KEY);
    this.check = checkRelease(vault, env.WEFT_VERSION);
    ctx.blockConcurrencyWhile(async () => {
      this.hubId = await digest("weft hub identity v1\n" + env.HUB_KEY);
      this.games = new Games(vault, this.hubId);
      this.inbox = new Inbox(vault, this.hubId);
      this.access = await Access.load(vault, env.BOOTSTRAP_HASH, Number(env.BOOTSTRAP_EXPIRES), env.HUB_PREFIX);
      this.catalog = new Catalog(vault, (msg) => this.broadcast(msg), (ids) => this.threadRoutes(ids),
        (id, message) => {
          const peer = this.machine(id);
          if (peer) send(peer, message);
        });
      await this.catalog.load();
      for (const machine of this.catalog.machines.values()) {
        if (!machine.endpoint || this.access.find(machine.id)?.role !== "machine") {
          const change = this.catalog.detach(machine.id);
          if (!change.writes.size) continue;
          await vault.write(change.writes);
          change.apply();
        }
      }
      const jobs = await vault.read<[string, Waiting][]>("operations") ?? [];
      for (const [id, job] of jobs) {
        const current = this.catalog.sessions.get(job.session.id);
        if (job.session.run_id && job.expires > Date.now() && current?.run_id === job.previous && this.access.find(job.machine)) {
          this.track(id, job);
        }
      }
      if (jobs.length !== this.waiting.size) await this.persistJobs();
      for (const socket of this.sockets()) {
        const id = connection(socket);
        if (id && socket.deserializeAttachment()?.listening && this.access.find(id)?.role === "machine") {
          this.catalog.online(id, true, false);
        }
      }
    });
  }

  async bootstrapStatus(hash: string) {
    return this.access.bootstrapStatus(hash);
  }

  async fetch(request: Request): Promise<Response> {
    const sockets = this.sockets();
    // Enrollment and management use short-lived signed sockets. Keep
    // their budget independent of the 64 devices' live connections.
    const pending = sockets.filter((one) => !connection(one));
    if (pending.length >= 24) {
      const oldest = pending.find((one) => one.deserializeAttachment()?.deadline < Date.now() + 12000);
      if (!oldest) return new Response("busy", { status: 429 });
      this.clearDeadline(oldest);
      oldest.close(1001, "retry handshake");
    }
    const [client, socket] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(socket);
    socket.serializeAttachment({ deadline: Date.now() + 18000 });
    this.deadlines.set(socket, setTimeout(() => {
      this.deadlines.delete(socket);
      if (socket.readyState === WebSocket.OPEN) socket.close(1001, "hello timed out");
    }, 18000));
    return new Response(null, { status: 101, webSocket: client });
  }

  private clearDeadline(socket: WebSocket) {
    clearTimeout(this.deadlines.get(socket) ?? null);
    this.deadlines.delete(socket);
  }

  // The Worker calls this only on upgrade. No credentials, control calls
  // or database reads in the relay's frame path.
  relayStatus(hash: string, room: string, verb: string, name: string): 101 | 403 | 404 {
    const socket = this.sockets().find((s) => s.deserializeAttachment()?.relay === hash);
    const device = socket && this.access.find(connection(socket));
    if (!device) return 403;
    if (verb === "listen" || verb === "accept") {
      return device.role === "machine" && (verb === "accept" || name === device.id) &&
        this.catalog.machines.get(device.id)?.endpoint?.room === room ? 101 : 403;
    }
    const target = this.catalog.machines.get(name);
    if (target?.endpoint?.room !== room || this.access.find(name)?.role !== "machine") return 403;
    if (verb === "agent") {
      return device.role === "machine" && this.machine(name) && this.catalog.remote.allows(device.id, name) ? 101 : 403;
    }
    if (verb === "thread") {
      return device.role === "machine" && this.catalog.machines.get(device.id)?.online && target.online &&
        !target.endpoint.isolated && this.machine(name) && this.catalog.references.allows(device.id, name) ? 101 : 403;
    }
    if (verb !== "connect") return 403;
    if (device.role === "machine") {
      const source = this.catalog.machines.get(device.id);
      if (!source?.endpoint || source.via !== name || name === device.id || target.via ||
          source.endpoint.isolated || target.endpoint.isolated) return 403;
    }
    if (target.online && this.machine(name)) return 101;
    // Only an authorized machine route can retry while its exit reconnects.
    return device.role === "machine" ? 404 : 403;
  }

  private sockets() {
    return this.ctx.getWebSockets().filter((socket) => socket.readyState === WebSocket.OPEN);
  }

  private machine(id: string) {
    return this.sockets().find((socket) => connection(socket) === id && this.access.find(id)?.role === "machine");
  }

  private clients() {
    return this.sockets().filter((socket) => this.access.find(connection(socket))?.role === "client");
  }

  private connectedClients() {
    const clients = this.clients();
    const versions = Object.fromEntries(clients.map((socket) =>
      [connection(socket)!, socket.deserializeAttachment().version ?? ""]));
    for (const socket of clients) send(socket, { type: "connected_clients", versions });
  }

  private broadcast(message: HubToClient) {
    if (message.type !== "notify") {
      for (const socket of this.clients()) send(socket, message);
      return;
    }
    // Give the reader time to acknowledge the turn before notifying.
    const id = message.session_id;
    const current = this.catalog.sessions.get(id);
    const ticket = current?.notice;
    clearTimeout(this.notices.get(id) ?? null);
    const deliver = () => {
      this.notices.delete(id);
      const session = this.catalog.sessions.get(id);
      const machine = session && this.catalog.machines.get(this.catalog.owner(session) ?? "");
      if (!machine || !session?.unread || session.notice !== ticket || session.state !== message.state ||
        session.archived) return;
      const clients = this.clients();
      const active = clients.filter((s) => s.deserializeAttachment()?.until > Date.now());
      for (const socket of active.length ? active : clients) send(socket, message);
    };
    // A non-blocking question can be acknowledged or superseded before
    // the completion grace period ends. Deliver it with its index update.
    if (current?.question_seq !== undefined && message.state === "running") deliver();
    else this.notices.set(id, setTimeout(deliver, 1500));
  }

  private configure(id: string, grantsOnly = false) {
    const machine = this.catalog.machines.get(id);
    const socket = this.machine(id);
    if (!machine?.endpoint || !socket) return;
    const exit = machine.via && this.catalog.machines.get(machine.via);
    const peers: string[] = [];
    const callers: string[] = [];
    const machines = [];
    if (!machine.endpoint.isolated) {
      for (const other of this.catalog.machines.values()) {
        if (other.id === id || !other.endpoint || other.endpoint.isolated || !this.access.find(other.id)) continue;
        machines.push({ id: other.id, name: other.name, online: other.online, version: other.version });
        if (other.online) peers.push(other.id);
        if (other.via === id) callers.push(other.endpoint.public_key);
      }
    }
    send(socket, { type: "remote_peers", machine: id, machines });
    send(socket, { type: "access", isolated: machine.endpoint.isolated, peers, clients: this.access.clients(), callers,
      exit: exit && exit.endpoint && !machine.endpoint.isolated && !exit.endpoint.isolated && this.access.find(exit.id)
        ? { machine_id: exit.id, endpoint: exit.endpoint } : null });
    if (!grantsOnly) {
      const jobs = [...this.waiting.values()].filter((job) => job.machine === id);
      const preparing = jobs.filter((job) => job.previous).map((job) => job.session.run_id);
      const reserved: [string, string][] = [];
      for (const { existing, session } of jobs) {
        if (existing && session.worktree) reserved.push([session.cwd, session.worktree]);
      }
      send(socket, this.catalog.config(machine, preparing, reserved));
    }
  }

  private threadRoutes(ids: Set<string> | RouteChanges) {
    for (const id of ids.keys()) {
      const socket = this.machine(id);
      const changed = ids instanceof Map ? ids.get(id) : undefined;
      if (!socket) continue;
      const routes = this.catalog.references.routes(id, this.catalog.machines, changed);
      send(socket, routes);
      const active = new Set(routes.active);
      const peers = new Set<string>();
      for (const link of routes.links) {
        if (!active.has(link.scope) || link.from !== id) continue;
        peers.add(link.target.id);
        if (link.to === id) peers.add(link.source.id);
      }
      const marks = Object.fromEntries([...peers].flatMap((key) => {
        const s = this.catalog.sessions.get(key);
        return s ? [[key, this.catalog.marks(s)]] : [];
      }));
      if (peers.size) send(socket, { type: "thread_events", marks });
    }
  }

  private async scheduleExpiry() {
    const deadline = Math.min(this.catalog.references.deadline(), this.inbox.deadline());
    if (Number.isFinite(deadline) && deadline < (await this.ctx.storage.getAlarm() ?? Infinity)) {
      await this.ctx.storage.setAlarm(deadline);
    }
  }

  async alarm() {
    const sweep = this.serial.then(async () => {
      await this.catalog.references.sweep(this.vault);
      await this.inbox.sweep(this.access.sharingClients());
      await this.scheduleExpiry();
    });
    this.serial = sweep.catch(() => {});
    await sweep;
  }

  // A presence change updates grants, never the session index.
  private presence(id: string, online: boolean, reconcile = false) {
    const machine = this.catalog.machines.get(id);
    if (!machine?.endpoint) return;
    if (!online) this.catalog.remote.end(id);
    if (machine.online !== online) this.catalog.online(id, online);
    else if (reconcile) this.broadcast({ type: "machine_changed", machine });
    else return;
    const related = this.catalog.references.neighbors(id);
    if (related.size) this.threadRoutes(related.add(id));
    if (!machine.endpoint.isolated) {
      for (const other of this.catalog.machines.values()) {
        if (other.id !== id && other.endpoint && !other.endpoint.isolated) this.configure(other.id, true);
      }
    }
  }

  // Only a machine whose routing flag changed needs a fresh session config.
  private refreshGrants(routes: string[] = []) {
    for (const id of this.catalog.machines.keys()) this.configure(id, !routes.includes(id));
  }

  private approvals() {
    for (const socket of this.clients()) send(socket, this.access.approvals(connection(socket)!));
  }

  private async manage(message: CloudRequest, signer: string): Promise<CloudReply> {
    if (message.type === "verify_domain") return this.access.verifyDomain(message.nonce, signer, this.env.WEFT_DOMAIN);
    if (message.type === "verify") return this.access.verify(message, signer);
    if (message.type === "confirm_machine") {
      const device = await this.access.authenticate(message.token, signer, "machine", message.machine_id);
      return device ? { type: "confirmed" } : { type: "rejected", reason: "check machine approval" };
    }
    if (!("token" in message)) return { type: "rejected", reason: "expected device" };
    const device = await this.access.authenticate(message.token, signer);
    // A retry after losing the leave acknowledgement reveals no registry information.
    if (!device && message.type === "leave") {
      await this.access.cancelJoining(message.token, signer);
      return { type: "left" };
    }
    if (device?.role !== "client") return { type: "rejected", reason: "pair a client first" };
    if (message.type === "decide") return this.access.decide(device.id, message.challenge, message.allow, message.isolated);
    if (message.type === "transfer_trust") return this.access.transfer(device.id, message.id);
    if ((message.type === "revoke" || message.type === "isolate") && !this.access.trusted(device.id)) {
      return { type: "rejected", reason: "Use the trusted device." };
    }
    switch (message.type) {
      case "invite_machine": return { type: "invitation", code: await this.access.invite("machine", message.isolated) };
      case "devices": return this.access.list(device.id);
      case "leave": {
        if (this.access.trusted(device.id)) return { type: "rejected", reason: "transfer trust" };
        const change = this.catalog.detach(device.id);
        await this.access.revoke(device.id, change.writes, true);
        change.apply();
        for (const peer of this.sockets()) if (connection(peer) === device.id) reject(peer, "unpaired");
        this.refreshGrants();
        this.connectedClients();
        return { type: "left" };
      }
      case "revoke": {
        const target = message.id;
        if (target === device.id || typeof target !== "string" || !/^[a-f0-9]{32}$/.test(target)) {
          return { type: "rejected", reason: "choose another device" };
        }
        if (!this.access.listed(target)) return this.access.list(device.id);
        // The registry, routes and pending work change in one transaction.
        // A failed write leaves the original device visible and retryable.
        const client = this.access.find(target)?.role === "client";
        const change = this.catalog.detach(target);
        change.writes.set("operations", this.operations(target));
        await this.access.revoke(target, change.writes);
        change.apply();
        this.refreshGrants(change.routes);
        for (const peer of this.sockets()) if (connection(peer) === target) reject(peer, "access revoked");
        if (client) this.connectedClients();
        for (const [id, job] of this.waiting) if (job.machine === target) this.cancelJob(id);
        return this.access.list(device.id);
      }
      case "isolate": {
        this.refreshGrants(await this.catalog.isolate(message.id, message.isolated));
        return this.access.list(device.id);
      }
      default: return { type: "rejected", reason: "unknown operation" };
    }
  }

  private async first(socket: WebSocket, frame: HubHandshake) {
    const state = socket.deserializeAttachment();
    if (!state?.deadline || Date.now() >= state.deadline) return socket.close(1001, "challenge expired");
    if (frame.type === "identify" && !state.nonce) {
      const nonce = random(32);
      socket.serializeAttachment({ deadline: state.deadline, nonce });
      return send(socket, { type: "nonce", nonce });
    }
    // Consume before the first await. A failed attempt closes the socket.
    socket.serializeAttachment(null);
    this.clearDeadline(socket);
    if (frame.type !== "signed" || !state.nonce || !await verifyProof(frame, state.nonce)) {
      return reject(socket, "device signature required");
    }
    const signer = frame.signing_key;
    const message: CloudRequest | Hello | Extract<ClientToHub, { type: "hello" }> = JSON.parse(frame.body);
    if (message.type !== "hello" && message.protocol !== PROTOCOL_VERSION) {
      return reject(socket, "check protocol");
    }
    if (message.type !== "hello") {
      const revision = this.access.revision;
      const reply = message.type === "enroll"
        ? await this.access.enroll(message, signer) : await this.manage(message, signer);
      if (this.access.revision !== revision ||
          (reply.type !== "rejected" && ["enroll", "transfer_trust", "decide"].includes(message.type))) {
        this.approvals();
      }
      send(socket, reply);
      return socket.close(1000);
    }
    if (message.protocol !== PROTOCOL_VERSION) {
      if (!await this.access.authenticate(message.token, signer)) return reject(socket, "check device");
      // A deployment can leave every client on a different protocol.
      // Refresh even then, outside the serialized control-message path.
      this.ctx.waitUntil(this.check().catch(() => null).then((release) => {
        if (socket.readyState === WebSocket.OPEN) reject(socket, "check protocol", release);
      }));
      return;
    }
    const before = this.access.revision;
    const device = "machine_id" in message
      ? await this.access.authenticate(message.token, signer, "machine", message.machine_id)
      : await this.access.authenticate(message.token, signer, "client");
    if (!device) return reject(socket, "check device and protocol");
    if (device.role === "machine") {
      if (!("machine_id" in message) || device.id !== message.machine_id) return reject(socket, "wrong machine");
      await this.catalog.register(device.id, device.public_key, message, device.initiallyIsolated);
      if (socket.readyState !== WebSocket.OPEN) {
        this.presence(device.id, !!this.machine(device.id)?.deserializeAttachment()?.listening);
        return;
      }
      this.machine(device.id)?.close(1000, "replaced");
      this.presence(device.id, false);
    } else if ("machine_id" in message) return reject(socket, "wrong device");
    // Reconnecting a phone must not republish every machine's session index.
    const joined = this.access.revision !== before;
    if (joined && device.role === "client") this.refreshGrants();
    if (socket.readyState !== WebSocket.OPEN) {
      if (joined) this.approvals();
      return;
    }
    const version = typeof message.version === "string" && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(message.version)
      ? message.version : "";
    const since = Date.now();
    if (device.role === "client") {
      const peers = this.sockets().filter((one) => connection(one) === device.id);
      if (peers.length >= 4) {
        const visible = (socket: WebSocket) => Number(socket.deserializeAttachment().until > since);
        peers.sort((a, b) => visible(a) - visible(b) || a.deserializeAttachment().since - b.deserializeAttachment().since);
        for (const old of peers.slice(0, -3)) {
          send(old, { type: "suspended" });
          old.close(1001, "suspended");
        }
      }
    }
    socket.serializeAttachment({
      signed: true, protocol: PROTOCOL_VERSION, id: device.id, relay: device.relay_hash, version, since,
    });
    if (device.role === "machine") {
      send(socket, { type: "welcome", version: this.env.WEFT_VERSION });
      this.configure(device.id);
      if (joined) this.approvals();
    } else {
      send(socket, { type: "welcome", version: this.env.WEFT_VERSION,
        hub_id: this.hubId, device_id: device.id, sharing: true });
      send(socket, this.catalog.snapshot());
      this.connectedClients();
      if (joined) this.approvals();
      else send(socket, this.access.approvals(device.id));
      this.ctx.waitUntil(this.check().then((release) => {
        if (release) send(socket, { type: "release", ...release });
      }).catch(() => {}));
    }
  }

  // A scheduled wake and a client can both beat an idle status report.
  // The writer confirms it is idle and parks just this thread until the
  // decision arrives, in order after the committed machine configuration.
  private pause(client: WebSocket, daemon: WebSocket, m: Archive, deletion?: Deletion) {
    if (this.pauses.size >= 32 || [...this.pauses.values()].some((p) => p.change.id === m.id)) {
      throw new Error("stop running sessions");
    }
    const request_id = random();
    const timer = setTimeout(() => {
      this.serial = this.serial.then(() => this.settle(request_id, daemon, false)).catch(() => {});
    }, 8000);
    const { id } = m;
    const change: Archive = m.type === "archive_session" ? { type: m.type, id, run_id: m.run_id,
      archive_seen: m.archive_seen, restore: m.restore, request_id: m.request_id } : m;
    const pause = { daemon, client, change, deletion, timer };
    this.pauses.set(request_id, pause);
    if (m.type === "delete_archived") return this.confirmDeletion(request_id, pause);
    send(daemon, { type: "prepare_archive", request_id, id });
  }

  private confirmDeletion(challenge: string, pause: Pause) {
    pause.confirming = true;
    send(pause.client, { type: "confirm_deletion", request_id: pause.change.request_id, challenge });
  }

  private async settle(request_id: string, daemon: WebSocket, idle: boolean) {
    const pause = this.pauses.get(request_id);
    if (!pause || pause.daemon !== daemon) return;
    this.pauses.delete(request_id);
    clearTimeout(pause.timer);
    const { client, change } = pause;
    try {
      const requester = this.access.find(connection(client));
      if (client.readyState !== WebSocket.OPEN) return;
      if (pause.deletion) {
        if (requester?.role !== "machine" || this.machine(requester.id) !== client) return;
        if (idle) return await this.deleteThread(requester.id, pause.deletion, pause);
        return send(client, { type: "thread_deletion", request_id: change.request_id, error: "Thread busy." });
      }
      if (requester?.role !== "client") return;
      if (idle && daemon.readyState === WebSocket.OPEN) await this.client(client, change, daemon);
      else send(client, { type: "config_saved", request_id: change.request_id, error: "busy" });
    } finally {
      if (change.type === "archive_session") send(daemon, { type: "archive_settled", request_id });
    }
  }

  private uses(id: string) {
    return [...this.waiting.values()].some(({ session: s }) =>
      [s.id, s.project_id, s.preset_id, s.forked_from].includes(id));
  }

  private async deleteThread(machine: string, m: Deletion, parked?: Pause) {
    const socket = this.machine(machine);
    if (!socket || typeof m.request_id !== "string" || !/^[a-f0-9]{32}$/.test(m.request_id)) return;
    let error: string | null = null;
    try {
      const change = this.catalog.deletion(machine, m);
      const { machine: owner } = this.catalog.archiveTarget(change);
      const daemon = this.machine(owner.id);
      if (!daemon || this.uses(change.id) || [...this.waiting.values()].some(job =>
        job.previous && job.session.id === m.source.id)) throw new Error("stop running sessions");
      if (!parked) return this.pause(socket, daemon, change, m);
      if (daemon !== parked.daemon || daemon.readyState !== WebSocket.OPEN) throw new Error("machine changed");
      await this.catalog.update(change);
      this.configure(owner.id);
    } catch (reason) {
      const why = reason instanceof Error && reason.message;
      error = why === "archive first" ? "Archive this thread before using --purge." :
        why === "update daemon" ? "Update the target machine's Weft server before using --purge." :
        why === "stop running sessions" ? "Thread busy." :
        "Use an available child or a thread mentioned from here. Check its archive state and connection.";
    }
    send(socket, { type: "thread_deletion", request_id: m.request_id, error });
  }

  private async client(socket: WebSocket, m: ClientToHub, parked?: WebSocket) {
    if (m.type === "watch_games") {
      if (this.access.find(connection(socket))?.role === "client" && typeof m.active === "boolean") {
        socket.serializeAttachment({ ...socket.deserializeAttachment(), games: m.active });
      }
      return;
    }
    if (m.type === "game") {
      const device = this.access.find(connection(socket));
      if (device?.role !== "client" || typeof m.request_id !== "string" || m.request_id.length > 64) return;
      try {
        const reply = await this.games.handle(m, device.signing_key, this.access.sharingClients(), () => {
          for (const peer of this.clients()) {
            if (peer !== socket && peer.deserializeAttachment().games) send(peer, { type: "game_changed" });
          }
        });
        return send(socket, reply);
      } catch {
        return send(socket, { type: "config_saved", request_id: m.request_id, error: "unavailable" });
      }
    }
    if (m.type === "list_shared" || m.type === "post_shared" || m.type === "upload_shared" ||
        m.type === "read_shared" || m.type === "delete_shared") {
      const device = this.access.find(connection(socket));
      if (device?.role !== "client" || typeof m.request_id !== "string" || m.request_id.length > 64) return;
      if (m.type === "list_shared") socket.serializeAttachment({ ...socket.deserializeAttachment(), inbox: true });
      try {
        const reply = await this.inbox.handle(m, device.signing_key, this.access.sharingClients(), () => {
          for (const peer of this.clients()) {
            if (peer.deserializeAttachment().inbox) send(peer, { type: "shared_changed" });
          }
        });
        if (m.type === "post_shared" && m.message.parts) await this.scheduleExpiry();
        return send(socket, reply);
      } catch {
        return send(socket, { type: "config_saved", request_id: m.request_id, error: "unavailable" });
      }
    }
    if (m.type === "stop_remote") {
      const error = this.catalog.remote.stop(m.job, m.challenge) ? null : "changed";
      return send(socket, { type: "config_saved", request_id: m.request_id, error });
    }
    if (m.type === "link_threads") {
      let error = null;
      try {
        await this.catalog.link(connection(socket)!, m);
        await this.scheduleExpiry();
      } catch (e) {
        error = e instanceof Error && e.message === "too many links" ? "limit" : "changed";
      }
      return send(socket, { type: "config_saved", request_id: m.request_id, error });
    }
    if (m.type === "presence") {
      socket.serializeAttachment({ ...socket.deserializeAttachment(), until: m.present ? Date.now() + 50000 : 0 });
      return;
    }
    if (m.type === "new_pairing") {
      const code = await this.access.invite("client");
      const image = qr(0, "M");
      image.addData(code);
      image.make();
      const lines = Array.from({ length: image.getModuleCount() }, (_, y) =>
        Array.from({ length: image.getModuleCount() }, (_, x) => image.isDark(y, x) ? "1" : "0").join(""));
      return send(socket, { type: "pairing_code", request_id: m.request_id, code, qr: lines, seconds: 600, error: null });
    }
    if (m.type === "create_session" || m.type === "fork_session" || m.type === "import_session" || m.type === "continue_session") {
      try {
        const id = random();
        const { machine, session, command } = this.catalog.start(m, id);
        if (!command) {
          await this.catalog.commitChoice(session);
          this.configure(machine);
          return send(socket, { type: "session_created", request_id: m.request_id, session_id: session.id, error: null });
        }
        return await this.prepare(machine, session, command, { client: socket, request: m.request_id });
      } catch {
        return send(socket, { type: "session_created", request_id: m.request_id, session_id: null,
          error: "check machine, preset and directory" });
      }
    }
    if (m.type === "restore_space" || m.type === "import_project") {
      let error = null;
      try {
        if ([...this.waiting.values()].some((job) => job.machine === m.space.machine_id)) {
          throw new Error("machine busy");
        }
        const replaces = m.type === "restore_space" ? m.replaces : undefined;
        if (replaces !== undefined && this.access.find(replaces)) throw new Error("machine still authorized");
        const target = this.access.find(m.space.machine_id);
        if (target?.role !== "machine") throw new Error("machine revoked");
        // The destination can confirm publication without another connection
        // to the source. Preflight and every new byte still require both peers.
        const commit = m.receipt !== null;
        if (commit) {
          const project = m.type === "import_project";
          const kind = project ? "project" : m.index_only ? "index" : "restore";
          const other = project ? m.source : replaces ?? "";
          const hash = await digest(JSON.stringify(m.space));
          const message = ['weft ' + kind + ' v1', target.id, other, hash].join("\n");
          if (typeof m.receipt !== "string" || !await verifySignature(target.signing_key, m.receipt, message)) {
            throw new Error("unconfirmed installation");
          }
        }
        await this.catalog.restore(m, commit);
        if (commit) this.configure(m.space.machine_id);
      } catch {
        error = "check the index and choose an empty machine";
      }
      return send(socket, { type: "space_restored", request_id: m.request_id, error });
    }
    if (m.type === "save_project" || m.type === "remove_config" ||
        m.type === "set_context_limit" || m.type === "archive_session" || m.type === "delete_archived") {
      const id = m.type === "save_project" ? null : m.id;
      if (id && this.uses(id)) {
        return send(socket, { type: "config_saved", request_id: m.request_id, error: "busy" });
      }
      try {
        if (m.type === "archive_session" && !m.restore) {
          const { machine } = this.catalog.archiveTarget(m);
          const daemon = this.machine(machine.id);
          if (parked && daemon !== parked) throw new Error("machine changed");
          if (daemon && !parked) return this.pause(socket, daemon, m);
        }
        const machine = await this.catalog.update(m);
        if (machine) this.configure(machine);
        return send(socket, { type: "config_saved", request_id: m.request_id, error: null });
      } catch (error) {
        const reason = error instanceof Error && error.message === "stop running sessions" ? "busy" :
          error instanceof Error && error.message === "update daemon" ? "update_daemon" :
          error instanceof Error && error.message === "in use" ? "in_use" : "changed";
        return send(socket, { type: "config_saved", request_id: m.request_id, error: reason });
      }
    }
    if (m.type === "route_machine" && !this.access.trusted(connection(socket)!)) {
      return send(socket, { type: "error", text: "Use the trusted device." });
    }
    const machine = await this.catalog.update(m).catch((error) => {
      // Undo an optimistic move if membership changed or the write failed.
      if (m.type === "order_machines") {
        send(socket, { type: "machines_ordered", ids: [...this.catalog.machines.keys()] });
      } else if (m.type === "order_all_pins") {
        for (const machine of this.catalog.machines.values()) send(socket, { type: "machine_changed", machine });
      } else if (m.type === "order_projects" || m.type === "order_pins" || m.type === "pin_session") {
        const session = m.type === "pin_session" && this.catalog.sessions.get(m.id);
        if (session) send(socket, { type: "session_changed", session });
        const id = m.type === "pin_session" ? session && this.catalog.owner(session) : m.machine_id;
        const machine = id && this.catalog.machines.get(id);
        if (machine) send(socket, { type: "machine_changed", machine });
      }
      throw error;
    });
    if (m.type === "rename_machine") this.refreshGrants();
    if (m.type === "route_machine") this.refreshGrants([m.id]);
    else if (machine) this.configure(machine);
  }

  private operations(excluding?: string) {
    // No CLI conversation id, command, token or WebSocket is persisted.
    return [...this.waiting].filter(([, job]) => job.machine !== excluding)
      .map(([id, { machine, session, previous, expires, existing, locationOnly, switchThrough }]) =>
        [id, { machine, session, previous, expires, existing, locationOnly, switchThrough }]);
  }

  private async prepare(
    machine: string, session: Session, command: Preparation, reply?: Waiting["reply"], switchThrough?: number,
  ) {
    const id = command.request_id;
    const daemon = this.machine(machine);
    if (!daemon) throw new Error("machine offline or busy");
    // Git checkout alone can take three minutes, plus several
    // metadata calls. Retain the destination across Worker restarts.
    const previous = command.type === "prepare_run" ? command.run_id : undefined;
    const prior = previous ? [...this.waiting].find(([, job]) => job.session.id === session.id) : undefined;
    if (prior) {
      // A later completed turn invalidates its predecessor's ticket.
      // Never displace a client request or a replay of the same turn.
      const job = prior[1];
      if (switchThrough === undefined || job.switchThrough === undefined || !(switchThrough > job.switchThrough) ||
          job.previous !== previous || job.machine !== machine) throw new Error("already switching");
      this.untrack(prior[0]);
    } else if (this.waiting.size >= 32) throw new Error("machine offline or busy");
    const source = "existing" in command && command.existing;
    const existing = source && ("id" in source ? source : true) || undefined;
    // A tune can land while either a UI or CLI checkout is being verified.
    const locationOnly = previous && this.catalog.sessions.get(session.id)?.effort === session.effort || undefined;
    this.track(id, { machine, session, previous, existing, locationOnly, switchThrough,
      expires: Date.now() + 15 * 60_000, reply });
    try {
      await this.persistJobs();
    } catch (error) {
      this.untrack(id);
      if (prior) this.track(...prior);
      throw error;
    }
    if (prior) this.configure(machine);
    return send(daemon, command);
  }

  private persistJobs() {
    return this.vault.put("operations", this.operations());
  }

  private track(id: string, job: Waiting) {
    this.waiting.set(id, job);
    job.timer = setTimeout(() => {
      this.serial = this.serial.then(() => this.failed(id)).catch(() => {});
    }, Math.max(0, job.expires - Date.now()));
  }

  private untrack(id: string) {
    clearTimeout(this.waiting.get(id)?.timer ?? null);
    this.waiting.delete(id);
  }

  private async failed(id: string) {
    const job = this.waiting.get(id);
    this.cancelJob(id);
    await this.persistJobs();
    if (job?.previous || job?.existing) this.configure(job.machine);
  }

  private cancelJob(id: string) {
    const job = this.waiting.get(id);
    if (!job) return;
    this.untrack(id);
    if (job.reply) send(job.reply.client, { type: "session_created", request_id: job.reply.request,
      session_id: null, error: "machine did not answer" });
  }

  private async daemon(machine: string, m: DaemonToHub) {
    if (m.type === "delete_thread") return this.deleteThread(machine, m);
    if (m.type === "provider_index") {
      const socket = this.machine(machine);
      if (!socket) return;
      try {
        const pending = Array.from(this.waiting.values(), (job) => job.session);
        const previous = this.catalog.machines.get(machine)?.thread_defaults;
        const ok = await this.catalog.providerIndex(machine, m.ids, m.removing, pending);
        if (previous !== this.catalog.machines.get(machine)?.thread_defaults) this.configure(machine);
        return send(socket, { type: "providers_checked", request_id: m.request_id, ok });
      } catch {
        return socket.close(1011, "provider index unavailable");
      }
    }
    if (m.type === "claim_remote") return this.catalog.remote.claim(machine, m.job, m.challenge);
    if (m.type === "remote_directory") {
      return this.catalog.remote.inspected(machine, m.job, m.challenge, m.directory);
    }
    if (m.type === "prepare_remote") return this.catalog.remote.prepare(machine, m.request);
    if (m.type === "finish_remote") return this.catalog.remote.finish(machine, m.job);
    if (m.type === "end_remote_turn") return this.catalog.remote.end(machine, m.turn);
    if (m.type === "update_links") {
      await this.catalog.references.update(this.vault, machine, m.action, m.scopes);
      if (m.action === "retire" && Array.isArray(m.scopes) && m.scopes.length <= 128) {
        const socket = this.machine(machine);
        if (socket) send(socket, { type: "links_retired", scopes: m.scopes });
      }
      return;
    }
    if (m.type === "session_status") {
      const next = await this.catalog.status(machine, m);
      if (m.location && m.state === "idle" && !m.background && m.through !== null) {
        try {
          const { session, command } = this.catalog.relocate(machine, m.id, m.location, random());
          await this.prepare(machine, session, command, undefined, m.through);
        } catch {
          // A newer turn, archive or concurrent switch wins. Never retry a move.
        }
      }
      if (next) {
        for (const id of this.catalog.references.listeners(m.id, this.catalog.machines)) {
          const socket = this.machine(id);
          if (socket) send(socket, { type: "thread_events", marks: { [m.id]: next } });
        }
      }
      return;
    }
    if (m.type === "register_project") {
      if ([...this.waiting.values()].some((job) => job.previous && job.session.id === m.source?.id)) return;
      try {
        await this.catalog.registerProject(machine, m);
      } catch {
        // A rejected or uncommitted request cannot confirm a registration.
        return;
      }
      // Also acknowledge a retry after the original Config was lost.
      return this.configure(machine);
    }
    if (m.type === "register_thread") {
      const id = m.registration?.id;
      if (typeof id !== "string" || !/^[a-f0-9]{32}$/.test(id) || typeof m.registration.retire !== "boolean") return;
      const owner = this.catalog.machines.get(machine);
      if (!owner?.endpoint) return;
      // Only this device can recover an acknowledgment. Never turn a
      // collision with another registration into a purge instruction.
      const existing = this.catalog.sessions.get(id);
      if (existing && this.catalog.owner(existing) !== machine) return;
      if (existing || retired(owner, id)) return this.configure(machine);
      if (this.catalog.projects.has(id) || this.catalog.presets.has(id) || this.catalog.machines.has(id) ||
          [...this.waiting.values()].some((job) => job.session.id === id)) return;
      const source = this.catalog.sessions.get(m.registration.source);
      const remote = m.registration.remote !== undefined;
      if (!remote && (source ? this.catalog.owner(source) !== machine :
          !retired(owner, m.registration.source))) return;
      const now = Date.now();
      let burst = this.registrations.get(machine);
      if (!burst || now - burst.since >= 60000) {
        this.registrations.set(machine, burst = { since: now, count: 0 });
      }
      if (++burst.count > 48) {
        this.machine(machine)?.close(1013, "retry registration later");
        return;
      }
      let thread: Session | undefined;
      try {
        if (!m.registration.retire && !this.catalog.references.full) {
          thread = remote ? this.catalog.remote.register(machine, m.registration)
            : this.catalog.registerThread(machine, m.registration);
        }
      } catch {
        // The source, its run or its project is no longer usable.
      }
      try {
        if (thread && source) await this.catalog.registerChild(machine, source, thread);
        else await this.catalog.commit([{ ...owner, rejected: [...(owner.rejected ?? []), id] }]);
      } catch {
        // If storage is unavailable, retry after reconnect. A transient
        // failure must never be treated as a definitive refusal.
        this.machine(machine)?.close(1011, "registration unavailable");
        return;
      }
      return this.configure(machine);
    }
    if (m.type !== "worktree_made" && m.type !== "session_copied" && m.type !== "run_prepared" && m.type !== "updating") return;
    const job = this.waiting.get(m.request_id);
    const copied = m.type === "session_copied" ? m : null;
    if (copied && (typeof copied.target !== "string" || !/^[a-f0-9]{32}$/.test(copied.target) ||
        typeof copied.request_id !== "string" || !/^[a-f0-9]{32}$/.test(copied.request_id))) return;
    const discard = () => {
      // A successful replay can race its original reply. Only reject an
      // unpublished, expired destination on the authenticated sender.
      const socket = this.machine(machine);
      if (socket && copied?.ok === true && !this.catalog.sessions.has(copied.target) &&
          ![...this.waiting.values()].some((other) => other.session.id === copied.target)) {
        send(socket, { type: "discard_copy", request_id: copied.request_id, target: copied.target });
      }
    };
    if (!job) return discard();
    if (job.machine !== machine || (copied && job.session.id !== copied.target)) return;
    const { session, reply } = job;
    if (m.type !== "updating" && (job.previous ? m.type !== "run_prepared" :
        m.type === "run_prepared" || !!(session.worktree && !session.forked_from) !== (m.type === "worktree_made"))) return;
    let error = m.type === "updating" ? "machine updating" :
      m.type === "session_copied" && m.ok !== true ? "machine could not prepare the session" : null;
    if (m.type === "run_prepared") {
      const current = this.catalog.sessions.get(session.id);
      const owner = this.catalog.machines.get(machine);
      if (!current || current.run_id !== job.previous || current.archive_revision !== session.archive_revision ||
          current.state === "running" || current.background ||
          current.state === "needs_input" || !m.cwd || typeof m.cwd !== "string" || m.cwd.length > 8192 ||
          !owner || current.archived) {
        error = "finish the turn, questions and queue before switching";
      } else {
        Object.assign(session, { cwd: m.cwd, updated_at: Math.floor(Date.now() / 1000), title: current.title,
          named: current.named, state: current.state, pinned: current.pinned, archived: current.archived,
          unread: current.unread, unread_mark: current.unread_mark, notice: current.notice, notice_seq: current.notice_seq });
      }
    }
    if (m.type === "worktree_made") {
      if (!m.cwd || typeof m.cwd !== "string" || m.cwd.length > 8192) error = "no worktree was made";
      else session.cwd = m.cwd;
    }
    const donor = typeof job.existing === "object" ? job.existing : undefined;
    if ((m.type === "run_prepared" || m.type === "worktree_made") && (m.restored || donor) &&
        (!job.existing || !this.catalog.hasCheckoutBinding(session, donor))) {
      error = "the shared checkout is no longer available";
    }
    if (this.catalog.owner(session) !== machine || !this.catalog.projects.has(session.project_id)) {
      error = "session destination no longer exists";
    }
    if (!error) {
      try {
        if (copied) await this.catalog.commit([session]);
        else await this.catalog.commitChoice(session, { locationOnly: job.locationOnly, existing: !!job.existing });
      } catch (failure) {
        // A committed local copy can be replayed after reconnect.
        if (copied) this.machine(machine)?.close(1011, "copy registration unavailable");
        throw failure;
      }
    }
    this.untrack(m.request_id);
    if (!error || job.previous || job.existing) this.configure(machine);
    if (reply) send(reply.client, { type: "session_created", request_id: reply.request,
      session_id: error ? null : session.id, error });
    await this.persistJobs();
    if (error) discard();
  }

  webSocketMessage(socket: WebSocket, raw: string | ArrayBuffer) {
    if (typeof raw !== "string" || raw.length > (connection(socket) ? 4 << 20 : 4096)) return reject(socket, "invalid frame");
    const run = async () => {
      if (socket.readyState !== WebSocket.OPEN) return;
      const message = JSON.parse(raw);
      if (!message || typeof message.type !== "string") return reject(socket, "invalid frame");
      const id = connection(socket);
      if (!id) return this.first(socket, message);
      const device = this.access.find(id);
      if (!device) return reject(socket, "access revoked");
      if (message.type === "ping") return send(socket, { type: "pong" });
      if (device.role === "machine") {
        if (this.machine(id) !== socket) return;
        if (message.type === "relay_ready" && typeof message.listening === "boolean") {
          socket.serializeAttachment({ ...socket.deserializeAttachment(), listening: message.listening });
          return this.presence(id, message.listening);
        }
        if (message.type === "archive_ready") {
          const pause = this.pauses.get(message.request_id);
          if (!pause || pause.daemon !== socket || pause.confirming) return;
          if (message.idle === true && pause.deletion) {
            // Keep the original timeout. The writer may have ended its
            // turn while the target was checking for outstanding work.
            return this.confirmDeletion(message.request_id, pause);
          }
          return this.settle(message.request_id, socket, message.idle === true);
        }
        if (message.type === "deletion_ready") {
          const pause = this.pauses.get(message.challenge);
          if (!pause?.confirming || pause.client !== socket) return;
          return this.settle(message.challenge, pause.daemon, message.live === true);
        }
        return this.daemon(id, message);
      }
      return this.client(socket, message);
    };
    this.serial = this.serial.then(run).catch((error) => {
      if (connection(socket)) send(socket, { type: "error", text: error instanceof Error && error.message === "stop running sessions"
        ? error.message : "The change could not be saved. Check the settings." });
      else if (socket.readyState === WebSocket.OPEN) socket.close(1011, "handshake failed");
    });
    return this.serial;
  }

  webSocketClose(socket: WebSocket) {
    this.clearDeadline(socket);
    const id = connection(socket);
    // On a wake-up the closing socket may already be absent from getWebSockets.
    // The other open sockets still remember the last relay grant.
    const listening = socket.deserializeAttachment()?.listening === true;
    socket.close(1000);
    for (const [key, pause] of this.pauses) {
      if (pause.daemon === socket || pause.client === socket) {
        this.serial = this.serial.then(() => this.settle(key, pause.daemon, false)).catch(() => {});
      }
    }
    if (this.access.find(id)?.role === "client") this.connectedClients();
    else if (id && !this.machine(id)) this.presence(id, false, listening);
  }

  webSocketError(socket: WebSocket) {
    this.webSocketClose(socket);
  }
}
