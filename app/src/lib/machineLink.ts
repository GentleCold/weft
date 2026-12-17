// Request IDs, partial frames and cancellation belong to a single tunnel.
// A transfer cannot acknowledge or cancel a request on the live connection.
import type { ClientToDaemon, DaemonToClient, Reply } from "../proto";
import { Frames } from "./history";
import { createLink, type Link } from "./link";
import { createRequests } from "./requests";
import type { Meeting } from "./tunnel";
import { Uplink, waitForTransfer } from "./uplink";

export function commandLanes(channel: MachineLink, transfer = false) {
  const drain = () => channel.link.drain(transfer);
  return {
    bulk: new Uplink(drain, "command"), interactive: new Uplink(drain, "interactive"),
    archive: new Uplink(drain, "shared"), files: new Uplink(drain, transfer ? "background" : "shared"),
  };
}

export class MachineLink {
  link!: Link<ClientToDaemon>;
  online = false;
  commands: ReturnType<typeof commandLanes>;

  constructor(transfer = false) {
    this.commands = commandLanes(this, transfer);
  }
  readonly frames = new Frames();
  readonly requests = createRequests<Reply>((id, expired) => {
    this.frames.drop(id);
    if (expired) this.link.send({ type: "cancel_request", request_id: id });
  });

  response(message: DaemonToClient, block?: Uint8Array): boolean {
    if (message.type === "chunk" && typeof message.lane === "string") {
      const active = this.requests.progress(message.lane);
      const result = active ? this.frames.read(message, block!) : undefined;
      this.link.send({ type: "chunk_ack" });
      if (!result) return true;
      if (result.type !== "response" || result.request_id !== message.lane) throw Error("invalid response");
      message = result;
    }
    if (message.type !== "response") return false;
    this.requests.settle(message.request_id, message.reply);
    return true;
  }

  close() {
    this.online = false;
    this.link.close();
    this.requests.abandon();
  }
}

interface Transfer {
  ready: Promise<MachineLink>;
  close(): void;
  users: number;
  timer?: number;
}

// A mobile connection can lose most of its bandwidth in a single round
// trip. Already queued bytes cannot be overtaken on the same socket.
export class Transfers {
  private current?: Transfer;

  constructor(private meeting: Meeting) {}

  close() {
    const current = this.current;
    this.current = undefined;
    window.clearTimeout(current?.timer);
    current?.close();
  }

  private open(): Transfer {
    const channel = new MachineLink(true);
    let cancel!: () => void;
    const ready = new Promise<MachineLink>((resolve, reject) => {
      cancel = () => {
        channel.close();
        reject(Error("offline"));
      };
      channel.link = createLink<DaemonToClient, ClientToDaemon>({
        meeting: this.meeting,
        onMessage: (message, block) => channel.response(message, block),
        onStatus: (status) => {
          if (status === "connecting") return;
          if (status !== "online") return this.close();
          channel.online = true;
          resolve(channel);
        },
      });
    });
    return { ready, close: cancel, users: 0 };
  }

  async run<T>(job: (channel: MachineLink) => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    const current = this.current ??= this.open();
    window.clearTimeout(current.timer);
    current.users++;
    let admitted = false;
    try {
      // A cancelled caller leaves the shared dial to any other waiters.
      const channel = await waitForTransfer(current.ready, signal);
      signal?.throwIfAborted();
      if (current !== this.current || !channel.online) throw Error("offline");
      admitted = true;
      return await job(channel);
    } finally {
      if (--current.users === 0 && current === this.current) {
        if (!admitted) this.close();
        else current.timer = window.setTimeout(() => this.close(), 20_000);
      }
    }
  }
}
