// A Room receives only upgrades authorized by the Hub. It pairs sockets
// and forwards Noise frames without holding session keys or message data.
// The listener receives open:<tunnel>. Once the matching daemon accepts,
// the caller receives ready and the endpoints can start their handshake.
import { DurableObject } from "cloudflare:workers";

/** What a socket is, kept with it so it survives the room's sleep. */
type Side = { role: "node"; name: string } | { role: "caller" | "callee"; tunnel: string };

const PATH = /^\/([0-9a-f]{32})\/(listen|connect|thread|agent|accept)\/([0-9a-z-]{32,36})$/;
const OPEN = 1;

export function relayRequest(request: Request, pathname: string) {
  const path = PATH.exec(pathname);
  if (!path) return;
  // Browsers cannot set custom handshake headers. Select the public
  // protocol only, so the second value is never reflected to the peer.
  const browser = /^weft,\s*([a-f0-9]{64})$/.exec(request.headers.get("Sec-WebSocket-Protocol") ?? "");
  const key = browser?.[1] ?? request.headers.get("x-weft-key");
  return { room: path[1], verb: path[2], name: path[3], key, browser: !!browser };
}

export class Room extends DurableObject<unknown> {
  private pending = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);
    // A waiting node keeps its connection alive without waking the room.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(request: Request): Promise<Response> {
    const [, , verb, name] = new URL(request.url).pathname.split("/");
    if (verb !== "listen" && this.ctx.getWebSockets().length >= 256) return new Response(null, { status: 429 });
    const [client, server] = Object.values(new WebSocketPair());
    if (verb === "listen") {
      // A node that comes back takes the place of its old connection.
      for (const old of this.ctx.getWebSockets(`node:${name}`)) old.close(1000, "replaced");
      this.take(server, `node:${name}`, { role: "node", name });
    } else if (verb === "connect" || verb === "thread" || verb === "agent") {
      const node = this.find(`node:${name}`);
      if (!node) return new Response("that node is not listening\n", { status: 404 });
      const tunnel = crypto.randomUUID();
      this.take(server, `caller:${tunnel}`, { role: "caller", tunnel });
      node.send(`open:${tunnel}`);
      this.pending.set(tunnel, setTimeout(() => {
        this.pending.delete(tunnel);
        if (server.readyState === OPEN && !this.find(`callee:${tunnel}`)) server.close(1001, "accept timed out");
      }, 10000));
    } else {
      const caller = this.find(`caller:${name}`);
      if (!caller || this.find(`callee:${name}`)) return new Response("no such tunnel\n", { status: 404 });
      this.take(server, `callee:${name}`, { role: "callee", tunnel: name });
      this.clearDeadline(name);
      caller.send("ready");
    }
    const headers = new Headers();
    if (request.headers.has("Sec-WebSocket-Protocol")) headers.set("Sec-WebSocket-Protocol", "weft");
    return new Response(null, { status: 101, webSocket: client, headers });
  }

  webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): void {
    // The listener's text heartbeat is handled by the auto response.
    // Uploads and replies use the same encrypted packet limit in both directions.
    if (typeof message === "string") return socket.close(1003, "expected a Noise packet");
    if (message.byteLength < 17 || message.byteLength > 65_535) return socket.close(1009, "invalid frame");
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

  private clearDeadline(tunnel: string) {
    clearTimeout(this.pending.get(tunnel) ?? null);
    this.pending.delete(tunnel);
  }

  private peerOf(socket: WebSocket): WebSocket | undefined {
    const side = socket.deserializeAttachment() as Side;
    if (side.role === "node") return undefined;
    if (socket.readyState !== OPEN) this.clearDeadline(side.tunnel);
    return this.find(`${side.role === "caller" ? "callee" : "caller"}:${side.tunnel}`);
  }
}
