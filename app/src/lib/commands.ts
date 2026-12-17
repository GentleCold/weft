// Short commands pass immediately during uploads, archive preparation
// and another session's paste. A lane owns one partial command at a time.
import { INDEX_REQUEST_LIMIT, PROMPT_LIMIT, type ClientToDaemon, type CommandLane, type Reply } from "../proto";
import type { Link } from "./link";
import type { Requests } from "./requests";
import type { Uplink } from "./uplink";
import { utf8 } from "./bytes";

/** Controls that act on a particular Codex goal even during a turn. */
export function goalAction(text: string): string | undefined {
  const match = /^\/goal(?:\s+(pause|clear|resume|status))?$/.exec(text.trim());
  if (match) return match[1] ?? "status";
}

export type TextCommand = Extract<ClientToDaemon, {
  type: "prompt" | "draft" | "edit_note" | "change_files" | "side" | "respond" | "term_input";
}>;

interface Connection {
  commands: Record<CommandLane, Uplink>;
  link: Link<ClientToDaemon>;
  requests: Requests<Reply>;
}

export async function transmit(
  connection: Connection, command: TextCommand | Extract<ClientToDaemon, { type: "ask" }>,
  valid: () => boolean, commit?: () => Promise<boolean>,
): Promise<boolean> {
  const { link, commands, requests } = connection;
  if (!valid()) return false;
  // Only a complete frame or the final part can start a turn. Earlier
  // fragments are local to this socket and safe to retry after a drop.
  const ready = async () => valid() && connection.commands === commands && (!commit || await commit() && valid());
  const lane = command.type === "ask" ? "archive" :
    command.type === "respond" || command.type === "side" ? "interactive" : "bulk";
  const active = () => !("request_id" in command) || requests.progress(command.request_id);
  const single = async () => {
    if (commit && !await ready()) return false;
    return connection.commands === commands && active() && link.send(command);
  };
  const encoded = JSON.stringify(command);
  if (encoded.length <= 2048) return single();
  let bytes = utf8.encode(encoded);
  if (bytes.length <= 6144) return single();
  if (bytes.length > (lane === "archive" ? INDEX_REQUEST_LIMIT : PROMPT_LIMIT + 4096)) {
    if (lane === "archive") throw new RangeError("archive index too large");
    return false;
  }
  let compressed = false;
  if (typeof CompressionStream === "function") {
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("deflate"));
    const packed = await new Response(stream).arrayBuffer();
    if (packed.byteLength < bytes.length) {
      bytes = new Uint8Array(packed);
      compressed = true;
    }
  }
  await commands[lane].send(bytes, async (offset, data, end) => {
    const last = end === bytes.length;
    if (last && commit && !await ready()) throw new Error("prompt withdrawn");
    const reply = await requests.ask((request_id) => valid() && connection.commands === commands &&
      active() && link.send({ type: "command_part", request_id, lane, offset, last, compressed }, data));
    if (reply.kind !== "transferred") throw new Error("command interrupted");
    if ("request_id" in command) requests.progress(command.request_id);
  });
  return true;
}
