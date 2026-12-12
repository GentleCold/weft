// The Weft relay: where a device, the hub and the machines meet, since they
// do not reach each other directly. It pairs two WebSockets and passes
// frames between them unread. What the frames say is encrypted between the
// two ends (crates/common/src/relay.rs, app/src/lib/tunnel.ts); the relay
// holds no key to it and stores nothing.
//
// One room per hub. In a room:
//
//   /<room>/listen/<node>    a hub or a daemon waits to be called. It hears
//                            `open:<tunnel>` for every caller, and `pong`
//                            for every `ping` it sends.
//   /<room>/connect/<node>   a caller asks for a tunnel to that node: 404
//                            when the node is not listening, else `ready`
//                            once the node has taken the tunnel.
//   /<room>/accept/<tunnel>  the node takes the tunnel.
//
// After `ready`, every frame of one side goes to the other as it is, and
// when one side closes the other is closed.
//
// Only the hub and its machines may wait in a room. They show a key in the
// `x-weft-key` header, made from the hub's token, and the room's name is
// the start of the key's hash: the relay checks one against the other and
// keeps nothing. A caller needs the room's name only, which a pairing code
// carries; whether it may talk to the node is settled between the two.

import { DurableObject } from "cloudflare:workers";

interface Env {
  ROOMS: DurableObjectNamespace<Room>;
}

/** What a socket is, kept with it so it survives the room's sleep. */
type Side = { role: "node"; name: string } | { role: "caller" | "callee"; tunnel: string };

const PATH = /^\/([0-9a-f]{32})\/(listen|connect|accept)\/([0-9A-Za-z-]{1,64})$/;
const OPEN = 1;

/** True when the request shows the key that the room is named after. */
async function holdsKey(request: Request, room: string): Promise<boolean> {
  const key = request.headers.get("x-weft-key") ?? "";
  if (!/^[0-9a-f]{64}$/.test(key)) return false;
  const bytes = Uint8Array.from(key.match(/../g) ?? [], (pair) => parseInt(pair, 16));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(hash.subarray(0, 16), (byte) => byte.toString(16).padStart(2, "0")).join("") === room;
}

export default {
  async fetch(request, env): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/") return new Response("weft relay\n");
    const path = PATH.exec(pathname);
    if (!path) return new Response("not found\n", { status: 404 });
    if (request.headers.get("Upgrade") !== "websocket") return new Response("expected a WebSocket\n", { status: 426 });
    if (path[2] !== "connect" && !(await holdsKey(request, path[1]))) {
      return new Response("this room takes another key\n", { status: 403 });
    }
    return env.ROOMS.getByName(path[1]).fetch(request);
  },
} satisfies ExportedHandler<Env>;

export class Room extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // A waiting node keeps its connection alive without waking the room.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(request: Request): Promise<Response> {
    const [, , verb, name] = new URL(request.url).pathname.split("/");
    const [client, server] = Object.values(new WebSocketPair());
    if (verb === "listen") {
      // A node that comes back takes the place of its old connection.
      for (const old of this.ctx.getWebSockets(`node:${name}`)) old.close(1000, "replaced");
      this.take(server, `node:${name}`, { role: "node", name });
    } else if (verb === "connect") {
      const node = this.find(`node:${name}`);
      if (!node) return new Response("that node is not listening\n", { status: 404 });
      const tunnel = crypto.randomUUID();
      this.take(server, `caller:${tunnel}`, { role: "caller", tunnel });
      node.send(`open:${tunnel}`);
    } else {
      const caller = this.find(`caller:${name}`);
      if (!caller || this.find(`callee:${name}`)) return new Response("no such tunnel\n", { status: 404 });
      this.take(server, `callee:${name}`, { role: "callee", tunnel: name });
      caller.send("ready");
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): void {
    const peer = this.peerOf(socket);
    if (peer) peer.send(message);
    // Half a tunnel carries nothing: its other end is gone or never came.
    else if ((socket.deserializeAttachment() as Side).role !== "node") socket.close(1001, "the other end is gone");
  }

  webSocketClose(socket: WebSocket): void {
    this.peerOf(socket)?.close(1000, "the other end closed");
    // Answers the close, which lets the side that closed finish at once.
    socket.close(1000);
  }

  webSocketError(socket: WebSocket): void {
    this.peerOf(socket)?.close(1001, "the other end failed");
  }

  private take(socket: WebSocket, tag: string, side: Side): void {
    this.ctx.acceptWebSocket(socket, [tag]);
    socket.serializeAttachment(side);
  }

  /** The open socket under `tag`. One that is closing still shows up for a moment. */
  private find(tag: string): WebSocket | undefined {
    return this.ctx.getWebSockets(tag).find((socket) => socket.readyState === OPEN);
  }

  private peerOf(socket: WebSocket): WebSocket | undefined {
    const side = socket.deserializeAttachment() as Side;
    if (side.role === "node") return undefined;
    return this.find(`${side.role === "caller" ? "callee" : "caller"}:${side.tunnel}`);
  }
}
