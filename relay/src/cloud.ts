// Optional personal hub. A relay-only deployment still builds index.ts.
import { DurableObject } from "cloudflare:workers";
import qr from "qrcode-generator";
import type {
  ClientToHub, CloudReply, CloudRequest, DaemonToHub, HubToClient, HubToDaemon, Release, Session,
} from "../../app/src/proto";
import { PROTOCOL_VERSION } from "../../app/src/proto/constants";
import { Access } from "./access";
import { Catalog, type Hello } from "./catalog";
import relay, { Room } from "./index";
import { mail, ready, type Mail } from "./mail";
import { checkRelease } from "./release";
import { random, Vault } from "./vault";

export { Room };

interface Env extends Mail {
  ROOMS: DurableObjectNamespace<Room>;
  HUB: DurableObjectNamespace<CloudHub>;
  HUB_KEY: string;
  BOOTSTRAP_HASH: string;
  BOOTSTRAP_EXPIRES: string;
  WEFT_VERSION: string;
}

export default {
  async fetch(request, env): Promise<Response> {
    if (new URL(request.url).pathname !== "/weft/v1") return relay.fetch(request, env);
    if (request.headers.get("Upgrade") !== "websocket") return new Response("WebSocket required", { status: 426 });
    if (!ready(env) || !/^[0-9a-f]{64}$/.test(env.HUB_KEY) || !/^[0-9a-f]{64}$/.test(env.BOOTSTRAP_HASH)) {
      return new Response("configure the hub first", { status: 503 });
    }
    return env.HUB.getByName("private").fetch(request);
  },
} satisfies ExportedHandler<Env>;

interface Waiting {
  machine: string;
  session: Session;
  expires: number;
  reply?: { client: WebSocket; request: string };
}

function send(socket: WebSocket, message: HubToClient | HubToDaemon | CloudReply) {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

function reject(socket: WebSocket, reason: string, release: Release | null = null) {
  send(socket, { type: "rejected", reason, release });
  socket.close(1008, "refused");
}

function connection(socket: WebSocket): string | undefined {
  return socket.deserializeAttachment()?.id;
}

export class CloudHub extends DurableObject<Env> {
  private readonly vault: Vault;
  private access!: Access;
  private catalog!: Catalog;
  private waiting = new Map<string, Waiting>();
  private serial = Promise.resolve();
  private readonly check: ReturnType<typeof checkRelease>;
  private notices = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const vault = this.vault = new Vault(ctx.storage, env.HUB_KEY);
    this.check = checkRelease(vault);
    ctx.blockConcurrencyWhile(async () => {
      this.access = await Access.load(vault, env.BOOTSTRAP_HASH, Number(env.BOOTSTRAP_EXPIRES));
      this.catalog = new Catalog(vault, (msg) => this.broadcast(msg));
      await this.catalog.load();
      for (const machine of this.catalog.machines.values()) {
        if (machine.endpoint && this.access.find(machine.id)?.role !== "machine") await this.catalog.revoke(machine.id);
      }
      const jobs = await vault.read<[string, Waiting][]>("operations") ?? [];
      for (const [id, job] of jobs) {
        if (job.expires > Date.now() && !this.catalog.sessions.has(job.session.id) && this.access.find(job.machine)) {
          this.track(id, job);
        }
      }
      if (jobs.length !== this.waiting.size) await this.persistJobs();
      for (const socket of this.sockets()) {
        const id = connection(socket);
        if (id && this.access.find(id)?.role === "machine") this.catalog.online(id, true, false);
      }
    });
  }

  async fetch(): Promise<Response> {
    const sockets = this.sockets();
    if (sockets.length >= 160 || sockets.filter((one) => !connection(one)).length >= 24) {
      return new Response("busy", { status: 429 });
    }
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    setTimeout(() => {
      if (!connection(pair[1]) && pair[1].readyState === WebSocket.OPEN) pair[1].close(1008, "hello timed out");
    }, 18000);
    return new Response(null, { status: 101, webSocket: pair[0] });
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

  private broadcast(message: HubToClient) {
    if (message.type !== "notify") {
      for (const socket of this.clients()) send(socket, message);
      return;
    }
    // A queued turn may start immediately. Give the reader the same
    // chance to acknowledge the previous turn as on a local Hub.
    const id = message.session_id;
    clearTimeout(this.notices.get(id) ?? null);
    this.notices.set(id, setTimeout(() => {
      this.notices.delete(id);
      const session = this.catalog.sessions.get(id);
      const machine = session && this.catalog.machines.get(this.catalog.owner(session) ?? "");
      if (!machine || !session?.unread || session.state !== message.text ||
        [id, session.project_id, session.bot_id].some((key) => machine.trash[key])) return;
      const clients = this.clients();
      const active = clients.filter((s) => s.deserializeAttachment()?.until > Date.now());
      for (const socket of active.length ? active : clients) send(socket, message);
    }, 1500));
  }

  private configure(id: string) {
    const machine = this.catalog.machines.get(id);
    const socket = this.machine(id);
    if (!machine?.endpoint || !socket) return;
    const exit = machine.via && this.catalog.machines.get(machine.via);
    const callers = [...this.catalog.machines.values()].flatMap((one) => one.via === id &&
      one.endpoint && !one.endpoint.isolated && !machine.endpoint?.isolated && this.access.find(one.id)
      ? [one.endpoint.public_key] : []);
    send(socket, { type: "access", isolated: !!machine.endpoint?.isolated, clients: this.access.clients(), callers,
      exit: exit && this.access.find(exit.id) ? exit.endpoint ?? null : null });
    send(socket, this.catalog.config(machine));
  }

  private refresh() {
    for (const key of this.catalog.machines.keys()) this.configure(key);
  }

  private async manage(message: CloudRequest): Promise<CloudReply> {
    if (message.type === "verify") {
      const result = await this.access.verify(message);
      if (result.type === "enrolled") this.refresh();
      return result;
    }
    if (!("token" in message)) return { type: "refused", reason: "expected device" };
    const device = await this.access.authenticate(message.token);
    if (device?.role !== "client") return { type: "refused", reason: "pair a client first" };
    switch (message.type) {
      case "invite_machine": return { type: "invitation", code: await this.access.invite("machine") };
      case "devices": return this.access.list(device.id);
      case "leave": {
        if (this.access.clients().length < 2) return { type: "refused", reason: "last client" };
        await this.access.revoke(device.id);
        for (const peer of this.sockets()) if (connection(peer) === device.id) reject(peer, "unpaired");
        this.refresh();
        return this.access.list(device.id);
      }
      case "revoke": {
        if (message.id === device.id || !this.access.find(message.id)) {
          return { type: "refused", reason: "choose another device" };
        }
        await this.access.revoke(message.id);
        for (const peer of this.sockets()) if (connection(peer) === message.id) reject(peer, "access revoked");
        await this.catalog.revoke(message.id);
        for (const [id, job] of this.waiting) if (job.machine === message.id) await this.failed(id);
        this.refresh();
        return this.access.list(device.id);
      }
      case "isolate": {
        await this.catalog.isolate(message.id, message.isolated);
        this.refresh();
        return this.access.list(device.id);
      }
      default: return { type: "refused", reason: "unknown operation" };
    }
  }

  private async first(socket: WebSocket, message: CloudRequest | Hello | Extract<ClientToHub, { type: "hello" }>) {
    if (message.type !== "hello") {
      send(socket, await this.manage(message));
      return socket.close(1000);
    }
    if (message.protocol !== PROTOCOL_VERSION) {
      if (!await this.access.authenticate(message.token)) return reject(socket, "check device");
      const cached = await this.vault.read<{ release?: Release }>("release");
      return reject(socket, "check protocol", cached?.release);
    }
    const device = await this.access.authenticate(message.token, !("machine_id" in message));
    if (!device) return reject(socket, "check device and protocol");
    if (device.role === "machine") {
      if (!("machine_id" in message) || device.id !== message.machine_id) return reject(socket, "wrong machine");
      await this.catalog.register(device.id, device.public_key, message);
      this.machine(device.id)?.close(1000, "replaced");
    } else if ("machine_id" in message) return reject(socket, "wrong device");
    socket.serializeAttachment({ id: device.id });
    send(socket, { type: "welcome", version: this.env.WEFT_VERSION });
    this.refresh();
    if (device.role === "client") {
      send(socket, this.catalog.snapshot());
      this.ctx.waitUntil(this.check().then((release) => {
        if (release) send(socket, release);
      }).catch(() => {}));
    }
  }

  private async client(socket: WebSocket, m: ClientToHub) {
    if (m.type === "presence") {
      socket.serializeAttachment({ id: connection(socket), until: m.present ? Date.now() + 50000 : 0 });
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
    if (m.type === "create_session" || m.type === "fork_session" || m.type === "import_session") {
      try {
        const id = random();
        const { machine, session, command } = this.catalog.start(m, id);
        if (!command) {
          await this.catalog.commit([session]);
          this.configure(machine);
          return send(socket, { type: "session_created", request_id: m.request_id, session_id: session.id, error: null });
        }
        const daemon = this.machine(machine);
        if (!daemon || this.waiting.size >= 32) throw new Error("machine offline or busy");
        // Git checkout alone can take three minutes, plus several
        // metadata calls. Retain the destination across Worker restarts.
        this.track(id, { machine, session, expires: Date.now() + 15 * 60_000,
          reply: { client: socket, request: m.request_id } });
        try {
          await this.persistJobs();
        } catch (error) {
          this.waiting.delete(id);
          throw error;
        }
        return send(daemon, command);
      } catch {
        return send(socket, { type: "session_created", request_id: m.request_id, session_id: null,
          error: "check machine, bot and directory" });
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
        await this.catalog.restore(m.space, replaces, m.type === "import_project");
        this.configure(m.space.machine_id);
      } catch {
        error = "check the index and choose an empty machine";
      }
      return send(socket, { type: "space_restored", request_id: m.request_id, error });
    }
    if (m.type === "empty_trash") {
      let error = null;
      try {
        if (this.waiting.size) throw new Error("stop running sessions");
        await this.catalog.empty(m.entries, m.sessions);
        this.refresh();
      } catch (problem) {
        error = problem instanceof Error && problem.message.startsWith("stop running")
          ? "stop running sessions" : "the recycle bin changed";
      }
      return send(socket, { type: "trash_emptied", request_id: m.request_id, error });
    }
    if ((m.type === "purge" || m.type === "recycle") && [...this.waiting.values()].some(({ session }) =>
      [session.bot_id, session.project_id, session.forked_from].includes(m.id))) {
      return send(socket, { type: "error", text: "stop running sessions" });
    }
    if (m.type === "save_project" && m.request_id) {
      try {
        await this.catalog.update(m);
        return send(socket, { type: "project_saved", request_id: m.request_id, error: null });
      } catch {
        return send(socket, { type: "project_saved", request_id: m.request_id, error: "check project and machine" });
      }
    }
    const machine = await this.catalog.update(m);
    if (m.type === "route_machine") this.refresh();
    else if (machine) this.configure(machine);
  }

  private persistJobs() {
    // No CLI conversation id, command, token or WebSocket is persisted.
    return this.vault.put("operations", [...this.waiting].map(([id, { machine, session, expires }]) =>
      [id, { machine, session, expires }]));
  }

  private track(id: string, job: Waiting) {
    this.waiting.set(id, job);
    setTimeout(() => {
      this.serial = this.serial.then(() => this.failed(id)).catch(() => {});
    }, Math.max(0, job.expires - Date.now()));
  }

  private async failed(id: string) {
    const job = this.waiting.get(id);
    if (!job) return;
    this.waiting.delete(id);
    if (job.reply) send(job.reply.client, { type: "session_created", request_id: job.reply.request,
      session_id: null, error: "machine did not answer" });
    await this.persistJobs();
  }

  private async daemon(machine: string, m: DaemonToHub) {
    if (m.type === "session_status") return this.catalog.status(machine, m);
    if (m.type !== "worktree_made" && m.type !== "session_copied") return;
    const job = this.waiting.get(m.request_id);
    if (!job || job.machine !== machine) return;
    const { session, reply } = job;
    if (Boolean(session.worktree && !session.forked_from) !== (m.type === "worktree_made")) return;
    let error = m.error ? "machine could not prepare the session" : null;
    if (m.type === "worktree_made") {
      if (!m.cwd || typeof m.cwd !== "string" || m.cwd.length > 8192) error = "no worktree was made";
      else {
        if (session.cwd === m.cwd) session.worktree = null;
        session.cwd = m.cwd;
      }
    }
    if (this.catalog.owner(session) !== machine || !this.catalog.projects.has(session.project_id)) {
      error = "session destination no longer exists";
    }
    if (!error) {
      session.model = this.catalog.bots.get(session.bot_id)!.model;
      await this.catalog.commit([session]);
      this.configure(machine);
    }
    this.waiting.delete(m.request_id);
    if (reply) send(reply.client, { type: "session_created", request_id: reply.request,
      session_id: error ? null : session.id, error });
    await this.persistJobs();
  }

  webSocketMessage(socket: WebSocket, raw: string | ArrayBuffer) {
    if (typeof raw !== "string" || raw.length > (connection(socket) ? 4 << 20 : 4096)) return reject(socket, "invalid frame");
    let delivery: Promise<void> | undefined;
    const run = async () => {
      if (socket.readyState !== WebSocket.OPEN || socket.deserializeAttachment()?.pending) return;
      const message = JSON.parse(raw);
      if (!message || typeof message.type !== "string") return reject(socket, "invalid frame");
      const id = connection(socket);
      if (!id && message.type === "enroll") {
        let code = "";
        const result = await this.access.enroll(message, (otp) => { code = otp; });
        if (code) {
          // Persist the challenge in order, but never block unrelated
          // control messages while waiting for a mail server.
          socket.serializeAttachment({ pending: true });
          delivery = mail(this.env, code).then(() => send(socket, result),
            () => send(socket, { type: "refused", reason: "Cannot deliver verification email." }))
            .finally(() => socket.close(1000));
        } else {
          send(socket, result);
          socket.close(1000);
        }
        return;
      }
      if (!id) return this.first(socket, message);
      const device = this.access.find(id);
      if (!device) return reject(socket, "access revoked");
      if (message.type === "ping") return send(socket, { type: "pong" });
      if (device.role === "machine") return this.daemon(id, message);
      return this.client(socket, message);
    };
    this.serial = this.serial.then(run).catch(() => {
      if (connection(socket)) send(socket, { type: "error", text: "The change could not be saved. Check the settings." });
      else reject(socket, "invalid request");
    });
    return this.serial.then(() => delivery);
  }

  webSocketClose(socket: WebSocket) {
    const id = connection(socket);
    if (id && !this.machine(id)) this.catalog.online(id, false);
    socket.close(1000);
  }

  webSocketError(socket: WebSocket) {
    this.webSocketClose(socket);
  }
}
