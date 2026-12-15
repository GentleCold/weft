// A password-protected portable file. Each chunk is authenticated in its
// original position. The encrypted index at the end seals the exact length.
import { utf8 } from "./bytes";
import { inTauri } from "./device";

const magic = utf8.encode("WEFTARC1");
const header = magic.length + 16;
const tag = 16;
const indexLimit = 16 << 20;
export const chunkSize = 1 << 20;
const count = 5;

async function derive(password: string, salt: Uint8Array<ArrayBuffer>) {
  const material = await crypto.subtle.importKey("raw", utf8.encode(password), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "PBKDF2", salt, iterations: 600000, hash: "SHA-256" },
    material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

function cipher(at: number, index = false) {
  const iv = new Uint8Array(12);
  const view = new DataView(iv.buffer);
  view.setUint32(0, index ? 1 : 0);
  view.setBigUint64(4, BigInt(at));
  return { name: "AES-GCM", iv, additionalData: magic };
}

export async function writer(password: string) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await derive(password, salt);
  const output = await destination();
  try {
    await output.write(new Uint8Array([...magic, ...salt]).buffer);
  } catch (error) {
    await output.cancel();
    throw error;
  }
  let cursor = header;
  return {
    position: () => cursor,
    cancel: output.cancel,
    async append(bytes: Uint8Array<ArrayBuffer>) {
      const data = await crypto.subtle.encrypt(cipher(cursor), key, bytes);
      await output.write(data);
      cursor += data.byteLength;
    },
    async finish(index: unknown) {
      const data = await crypto.subtle.encrypt(cipher(cursor, true), key, utf8.encode(JSON.stringify(index)));
      if (data.byteLength > indexLimit) throw new Error("index too large");
      const size = new DataView(new ArrayBuffer(4));
      size.setUint32(0, data.byteLength);
      await output.write(data);
      await output.write(size.buffer);
      return output.finish();
    },
  };
}

export type Source = Blob | { size: number; read: (start: number, end: number) => Promise<ArrayBuffer> };

export async function reader(file: Source, password: string) {
  const read = (start: number, end: number) => file instanceof Blob
    ? file.slice(start, end).arrayBuffer() : file.read(start, end);
  const prefix = new Uint8Array(await read(0, header));
  if (prefix.length !== header || !magic.every((byte, i) => prefix[i] === byte)) throw new Error("invalid archive");
  const size = new DataView(await read(file.size - 4, file.size)).getUint32(0);
  const end = file.size - 4 - size;
  if (size > indexLimit || end < header) throw new Error("invalid index");
  const key = await derive(password, prefix.slice(magic.length));
  const plain = await crypto.subtle.decrypt(cipher(end, true), key, await read(end, file.size - 4));
  return {
    index: JSON.parse(new TextDecoder().decode(plain)),
    async chunk(start: number, offset: number, bytes: number) {
      const cursor = start + offset + Math.floor(offset / chunkSize) * tag;
      const last = cursor + Math.min(chunkSize, bytes - offset) + tag;
      if (start < header || last > end || last <= cursor) throw new Error("archive bounds");
      return new Uint8Array(await crypto.subtle.decrypt(cipher(cursor), key, await read(cursor, last)));
    },
  };
}

export interface Copy {
  name: string;
  path: string;
}

async function browserCopies(change?: { name: string; file: Blob }) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("weft.archives", 1);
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
        if (change) for (const entry of request.result.slice(0, -count)) store.delete(entry.name);
      };
      tx.oncomplete = () => resolve(request.result.slice(-count).reverse());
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
        await invoke("archive_append", part, { headers: { "x-weft-id": id, "x-weft-offset": String(offset) } });
        offset += part.byteLength;
      }
    },
    cancel: () => invoke("archive_cancel", { id }).catch(() => {}),
    finish: () => invoke<string>("archive_finish", { id, bytes: offset }),
  };
}

export async function localArchive(name: string): Promise<Source> {
  if (!inTauri) {
    const found = (await browserCopies()).find((entry) => entry.name === name);
    if (!found) throw new Error("archive not found");
    return found.file;
  }
  const { invoke } = await import("@tauri-apps/api/core");
  const size = await invoke<number>("archive_size", { name });
  return {
    size,
    async read(start, end) {
      if (start < 0 || end > size || end <= start || end - start > indexLimit) throw new Error("archive bounds");
      const data = new Uint8Array(end - start);
      for (let offset = start; offset < end;) {
        const length = Math.min(chunkSize + tag, end - offset);
        const part = await invoke<ArrayBuffer>("archive_read", { name, offset, length });
        if (part.byteLength !== length) throw new Error("incomplete archive");
        data.set(new Uint8Array(part), offset - start);
        offset += length;
      }
      return data.buffer;
    },
  };
}
