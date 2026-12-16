// Each file has its own randomly generated key. Each chunk is authenticated in its
// original position. The encrypted index at the end seals the exact length.
import { open, seal } from "./credentials";
import { fromBase64, toBase64, utf8 } from "./bytes";
import { inTauri } from "./device";
import { sendChunk } from "./documentSave";

const magic = utf8.encode("WEFTARC3");
const context = "weft archive key v3";
// Device envelope: 12-byte nonce, base64 of a 256-bit key, 16-byte tag.
const header = magic.length + 12 + 44 + 16;
const tag = 16;
const indexLimit = 16 << 20;
export const chunkSize = 1 << 20;
export const retainedCopies = 5;

function cipher(aad: Uint8Array<ArrayBuffer>, at: number, index = false) {
  const iv = new Uint8Array(12);
  const view = new DataView(iv.buffer);
  view.setUint32(0, index ? 1 : 0);
  view.setBigUint64(4, BigInt(at));
  return { name: "AES-GCM", iv, additionalData: aad };
}

async function importKey(raw: Uint8Array<ArrayBuffer>) {
  if (raw.length !== 32) throw new Error("invalid archive key");
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function writer() {
  const raw = crypto.getRandomValues(new Uint8Array(32));
  const wrapped = fromBase64(await seal(context, toBase64(raw)));
  const prefix = new Uint8Array([...magic, ...wrapped]);
  const key = await importKey(raw);
  raw.fill(0);
  const output = await destination();
  try {
    await output.write(prefix.buffer);
  } catch (error) {
    await output.cancel();
    throw error;
  }
  let cursor = header;
  return {
    position: () => cursor,
    cancel: output.cancel,
    async append(bytes: Uint8Array<ArrayBuffer>) {
      const data = await crypto.subtle.encrypt(cipher(prefix, cursor), key, bytes);
      await output.write(data);
      cursor += data.byteLength;
    },
    async finish(index: unknown) {
      const data = await crypto.subtle.encrypt(cipher(prefix, cursor, true), key, utf8.encode(JSON.stringify(index)));
      if (data.byteLength > indexLimit) throw new Error("index too large");
      const size = new DataView(new ArrayBuffer(4));
      size.setUint32(0, data.byteLength);
      await output.write(data);
      await output.write(size.buffer);
      // A long transfer can outlive the device key. Check the envelope
      // before publishing this copy and retiring a known good one.
      await recover(prefix);
      return output.finish();
    },
  };
}

export type Source = Blob | { size: number; read: (start: number, end: number) => Promise<ArrayBuffer> };

function read(file: Source, start: number, end: number) {
  return file instanceof Blob ? file.slice(start, end).arrayBuffer() : file.read(start, end);
}

export class NeedKey extends Error {}

async function recover(prefix: Uint8Array<ArrayBuffer>) {
  const raw = await open(context, toBase64(prefix.subarray(magic.length)));
  return "WK3-" + raw;
}

async function envelope(file: Source) {
  if (file.size < header + tag + 4) throw new Error("invalid archive");
  const prefix = new Uint8Array(await read(file, 0, header));
  if (!magic.every((byte, i) => prefix[i] === byte)) throw new Error("invalid archive");
  return prefix;
}

export async function recoveryKey(file: Source) {
  const key = await recover(await envelope(file));
  await reader(file, key);
  return key;
}

export async function reader(file: Source, recovery = "") {
  const prefix = await envelope(file);
  const size = new DataView(await read(file, file.size - 4, file.size)).getUint32(0);
  const end = file.size - 4 - size;
  if (size > indexLimit || end < header) throw new Error("invalid index");
  if (!recovery) recovery = await recover(prefix).catch(() => { throw new NeedKey(); });
  if (!recovery.startsWith("WK3-")) throw new Error("invalid recovery key");
  const key = await importKey(fromBase64(recovery.slice(4)));
  const plain = await crypto.subtle.decrypt(cipher(prefix, end, true), key, await read(file, end, file.size - 4));
  return {
    index: JSON.parse(new TextDecoder().decode(plain)),
    async chunk(start: number, offset: number, bytes: number) {
      const cursor = start + offset + Math.floor(offset / chunkSize) * tag;
      const last = cursor + Math.min(chunkSize, bytes - offset) + tag;
      if (start < header || last > end || last <= cursor) throw new Error("archive bounds");
      return new Uint8Array(await crypto.subtle.decrypt(cipher(prefix, cursor), key, await read(file, cursor, last)));
    },
  };
}

export interface Copy {
  name: string;
  path: string;
}

async function browserCopies(change?: { name: string; file: Blob }) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("weft.archives.v3", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("copies");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise<{ name: string; file: Blob }[]>((resolve, reject) => {
      const tx = db.transaction("copies", change ? "readwrite" : "readonly");
      const store = tx.objectStore("copies");
      if (change) store.add(change, change.name);
      const request = store.getAll();
      request.onsuccess = () => {
        if (change) for (const entry of request.result.slice(0, -retainedCopies)) store.delete(entry.name);
      };
      tx.oncomplete = () => resolve(request.result.slice(-retainedCopies).reverse());
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export async function copies(): Promise<Copy[]> {
  if (!inTauri) return (await browserCopies()).map(({ name }) => ({ name, path: name }));
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke("archive_list");
}

// Native clients stream encrypted bytes straight to a temporary file. Only
// the development browser uses a Blob as the IndexedDB transaction value.
async function destination() {
  if (!inTauri) {
    const parts: BlobPart[] = [];
    return {
      write: async (bytes: ArrayBuffer) => { parts.push(bytes); },
      cancel: async () => { parts.length = 0; },
      async finish() {
        const name = "weft-" + Date.now() + ".weft";
        await browserCopies({ file: new Blob(parts, { type: "application/octet-stream" }), name });
        return name;
      },
    };
  }
  const { invoke } = await import("@tauri-apps/api/core");
  const id = await invoke<string>("archive_start");
  let offset = 0;
  return {
    async write(bytes: ArrayBuffer) {
      for (let at = 0; at < bytes.byteLength; at += chunkSize + tag) {
        const part = bytes.byteLength <= chunkSize + tag ? bytes : bytes.slice(at, at + chunkSize + tag);
        await sendChunk("archive_append", id, offset, part);
        offset += part.byteLength;
      }
    },
    cancel: () => invoke("archive_cancel", { id }).catch(() => {}),
    finish: () => invoke<string>("archive_finish", { id, bytes: offset }),
  };
}

async function browserArchive(name: string) {
  const found = (await browserCopies()).find((entry) => entry.name === name);
  if (!found) throw new Error("archive not found");
  return found.file;
}

// Native platforms hand a file to the OS. Never build a second copy in the WebView.
export async function exportArchive(name: string) {
  if (inTauri) {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<boolean | null>("archive_reveal", { name });
  }
  const link = document.createElement("a");
  link.href = URL.createObjectURL(await browserArchive(name));
  link.download = name;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(link.href), 30000);
}

export async function localArchive(name: string): Promise<Source> {
  if (!inTauri) return browserArchive(name);
  const { invoke } = await import("@tauri-apps/api/core");
  const size = await invoke<number>("archive_size", { name });
  return {
    size,
    async read(start, end) {
      if (start < 0 || end > size || end <= start || end - start > indexLimit) throw new Error("archive bounds");
      const data = new Uint8Array(end - start);
      for (let offset = start; offset < end;) {
        const length = Math.min(chunkSize + tag, end - offset);
        const part = new Uint8Array(await invoke<ArrayBuffer | number[]>("archive_read", { name, offset, length }));
        if (part.byteLength !== length) throw new Error("incomplete archive");
        data.set(part, offset - start);
        offset += length;
      }
      return data.buffer;
    },
  };
}
