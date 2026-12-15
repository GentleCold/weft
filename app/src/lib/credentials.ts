// Only encrypted credentials enter localStorage. The non-extractable key
// lives in a separate IndexedDB database, independent of session caches.
import { fromBase64, toBase64, utf8 } from "./bytes";

async function deviceKey(create: boolean): Promise<CryptoKey> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("weft.identity", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("keys");
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
  try {
    const candidate = create && await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    return await new Promise<CryptoKey>((resolve, reject) => {
      const tx = db.transaction("keys", create ? "readwrite" : "readonly");
      const store = tx.objectStore("keys");
      const get = store.get("pairing");
      get.onsuccess = () => {
        if (!get.result && candidate) store.add(candidate, "pairing");
      };
      tx.oncomplete = () => {
        const key = get.result || candidate;
        if (key) resolve(key);
        else reject(new Error("device key unavailable"));
      };
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export async function seal(context: string, plain: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const params = { name: "AES-GCM", iv, additionalData: utf8.encode(context) };
  const cipher = await crypto.subtle.encrypt(params, await deviceKey(true), utf8.encode(plain));
  const out = new Uint8Array(iv.length + cipher.byteLength);
  out.set(iv);
  out.set(new Uint8Array(cipher), iv.length);
  return toBase64(out);
}

export async function open(context: string, sealed: string) {
  const data = fromBase64(sealed);
  const params = { name: "AES-GCM", iv: data.subarray(0, 12), additionalData: utf8.encode(context) };
  const plain = await crypto.subtle.decrypt(params, await deviceKey(false), data.subarray(12));
  return new TextDecoder().decode(plain);
}
