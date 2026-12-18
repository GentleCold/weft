// One immutable snapshot per save. Never keep daemon paths as a substitute
// for upload bytes. They can expire once the synchronized draft is cleared.
import { editFile, savedStashes, writeEdit } from "../lib/cache";
import { deviceCipher, open, seal } from "../lib/credentials";
import { UPLOAD_LIMIT } from "../proto";
import { profileKey } from "./pairing";

interface Part {
  marker: string;
  name: string;
  type: string;
  address: string;
}

interface Draft {
  text: string;
  owner: string;
  parts: Part[];
  // Only an explicit sync intent in the authenticated payload permits delivery.
  sync?: boolean;
}

export interface Stash extends Draft {
  key: string;
  at: number;
}

const context = (key: string, address = "") => JSON.stringify([profileKey("weft.stash"), key, address]);

export async function saveStash(id: string, owner: string, text: string, files: Map<string, File>) {
  const key = "stash:" + id + ":sync:" + crypto.randomUUID();
  const parts: Part[] = [];
  const bytes = new Map<string, Uint8Array<ArrayBuffer>>();
  const cipher = await deviceCipher();
  for (const [marker, file] of files) {
    if (!text.includes(marker) || file.size > UPLOAD_LIMIT) throw new Error("invalid attachment");
    const address = crypto.randomUUID();
    parts.push({ marker, address, type: file.type, name: file.name });
    bytes.set(address, await cipher.seal(context(key, address), await file.arrayBuffer()));
  }
  const sealed = await seal(context(key), JSON.stringify({ text, owner, parts, sync: true }));
  const at = Date.now();
  const committed = await writeEdit(["stash", key], 0, (store) => {
    store.put({ key, id, at, sealed, revision: 1 }, ["stash", key]);
    for (const [address, data] of bytes) store.put(data, [key, address]);
  });
  if (!committed) throw new Error("stash unavailable");
  return { key, owner, text, parts, at, sync: true };
}

export async function listStashes(id: string): Promise<Stash[]> {
  const rows = await savedStashes(id);
  return Promise.all(rows.sort((a, b) => b.at - a.at).map(async ({ key, at, sealed }) => {
    if (!key.startsWith("stash:" + id + ":")) throw new Error("invalid stash");
    const draft: Draft = JSON.parse(await open(context(key), sealed));
    return { ...draft, key, at };
  }));
}

export async function restoreStash(stash: Stash, owner: string): Promise<Map<string, File>> {
  if (stash.owner !== owner) throw new Error("machine changed");
  const files = new Map<string, File>();
  const cipher = await deviceCipher();
  for (const { marker, name, type, address } of stash.parts) {
    const data = await editFile(stash.key, address);
    if (!data) throw new Error("missing file");
    const bytes = await cipher.open(context(stash.key, address), data);
    files.set(marker, new File([bytes], name, { type }));
  }
  // A second window might have removed the snapshot during decryption.
  if (!await writeEdit(["stash", stash.key], 1, () => {})) throw new Error("stash removed");
  return files;
}

// An upload may reveal an absolute path long enough to push the message
// over the wire limit. Keep its bytes recoverable without retrying it.
export async function keepOnDevice(id: string, row: Stash) {
  const { key, at, owner, text, parts } = row;
  const sealed = await seal(context(key), JSON.stringify({ owner, text, parts }));
  if (!await writeEdit(["stash", key], 1, (store) => {
    store.put({ key, id, at, sealed, revision: 1 }, ["stash", key]);
  })) throw new Error("stash removed");
}

export async function deleteStash({ key }: Stash) {
  if (!await writeEdit(["stash", key], 1, (store) => {
    store.delete(["stash", key]);
    store.delete(IDBKeyRange.bound([key], [key, []]));
  })) throw new Error("stash removed");
}
