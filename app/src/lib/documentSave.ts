// Keep document bytes inside the app until the user chooses a destination.
// Raw IPC is unavailable on Android, including for archive chunks.
import { toBase64, utf8 } from "./bytes";
import { android } from "./device";
import { baseName, extension } from "./paths";
import { UPLOAD_LIMIT } from "../proto";

export async function sendChunk(command: "archive_append" | "document_append", id: string, offset: number, bytes: ArrayBuffer) {
  const { invoke } = await import("@tauri-apps/api/core");
  const data = android ? { base64: toBase64(new Uint8Array(bytes)) } : bytes;
  await invoke(command, data, { headers: { "x-weft-id": id, "x-weft-offset": String(offset) } });
}

/** A name is only a suggestion. Never pass a path to the picker. */
export function suggestedName(path: string) {
  let name = baseName(path).replace(/[\\/:*?"<>|\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "_")
    .trim().replace(/[. ]+$/, "");
  if (/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(\.|$)/i.test(name)) name = "_" + name;
  if (!name) return "document";
  if (utf8.encode(name).length <= 240) return name;
  const suffix = extension(name);
  const end = suffix && suffix.length <= 20 ? name.slice(-suffix.length - 1) : "";
  let prefix = "", left = 240 - utf8.encode(end).length;
  for (const char of name) {
    left -= utf8.encode(char).length;
    if (left < 0) break;
    prefix += char;
  }
  return prefix + end;
}

export async function saveDocument(file: Blob, name: string, progress: (percent: number) => void) {
  if (file.size > UPLOAD_LIMIT) throw new Error("file too large");
  const { invoke } = await import("@tauri-apps/api/core");
  const id = crypto.randomUUID();
  const chunk = 512 << 10;
  try {
    for (let offset = 0; offset < file.size; offset += chunk) {
      const bytes = await file.slice(offset, offset + chunk).arrayBuffer();
      await sendChunk("document_append", id, offset, bytes);
      progress(Math.floor(100 * (offset + bytes.byteLength) / file.size));
    }
    if (!file.size) progress(100);
    return await invoke<boolean>("document_save", { id, name: suggestedName(name), bytes: file.size });
  } catch (error) {
    await invoke("document_cancel", { id }).catch(() => {});
    throw error;
  }
}
