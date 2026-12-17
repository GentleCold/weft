// Each request owns one short-lived worker. A slow file must not hold
// the main thread while JSON is assembled and the file is decoded.
import { fromBase64 } from "./bytes";
import type { DaemonToClient, Reply } from "../proto";

export type FileReply = Extract<Reply, { kind: "file" }> & { decoded?: { bytes: ArrayBuffer; blob: Blob } };

const parts: string[] = [];
self.onmessage = ({ data }: MessageEvent<{ text: string; last: boolean; id: string }>) => {
  parts.push(data.text);
  if (!data.last) return;
  const frame: DaemonToClient = JSON.parse(parts.join(""));
  parts.length = 0;
  if (frame.type !== "response" || frame.request_id !== data.id) throw new Error("invalid file response");
  if (frame.reply.kind !== "file" || frame.reply.data === null) return self.postMessage(frame.reply);
  const reply: FileReply = frame.reply;
  const bytes = fromBase64(frame.reply.data).buffer;
  if (bytes.byteLength !== reply.size) throw new Error("file size changed");
  reply.data = null;
  reply.decoded = { bytes, blob: new Blob([bytes], { type: reply.mime }) };
  self.postMessage(reply, { transfer: [bytes] });
};
