// Only encrypted credentials enter localStorage. The non-extractable key
// lives in a separate IndexedDB database, independent of session caches.
import { sha256 } from "@noble/hashes/sha2.js";
import { fromBase64, hex, toBase64, utf8 } from "./bytes";

export const signingSeed = (secret: string) => sha256(utf8.encode("weft device signing v1\n" + secret));

async function loadKey(create: boolean, name: "pairing" | "address" = "pairing"): Promise<CryptoKey> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("weft.identity", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("keys");
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
  try {
    const candidate = create && (name === "address"
      ? await crypto.subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, false, ["sign"])
      : await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]));
    return await new Promise<CryptoKey>((resolve, reject) => {
      const tx = db.transaction("keys", create ? "readwrite" : "readonly");
      const store = tx.objectStore("keys");
      const get = store.get(name);
      get.onsuccess = () => {
        if (!get.result && candidate) store.add(candidate, name);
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

// Local filenames are predictable. Address their encrypted records
// with an independent non-extractable key, shared by this device's windows.
let addressing: Promise<CryptoKey> | undefined;
export async function deviceAddress(scope: string) {
  const key = await (addressing ??= loadKey(true, "address").catch((error) => {
    addressing = undefined;
    throw error;
  }));
  if (key.extractable || key.algorithm.name !== "HMAC") throw new Error("invalid address key");
  return hex(new Uint8Array(await crypto.subtle.sign("HMAC", key, utf8.encode(scope))));
}

// Only an explicit pairing attempt can create a device key. Re-read the
// non-extractable key for each write: an open window may outlive its
// IndexedDB storage, or another window may have replaced that storage.
let proof: Promise<{ iv: Uint8Array<ArrayBuffer>; data: ArrayBuffer }> | undefined;
async function deviceKey(create = false) {
  const key = await loadKey(create && !proof);
  if (key.extractable || key.algorithm.name !== "AES-GCM") throw new Error("invalid device key");
  if (!proof) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    proof = crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new Uint8Array())
      .then((data) => ({ iv, data }));
    await proof;
  } else {
    const { iv, data } = await proof;
    await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, data);
  }
  return key;
}

export async function prepareDevice() {
  await deviceKey(true);
}

// One proof for a bounded operation. A history page batch can contain
// thousands of rows and must not reopen the key database for each row.
export async function deviceCipher() {
  const key = await deviceKey();
  return {
    async seal(context: string, plain: ArrayBuffer | Uint8Array<ArrayBuffer>) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const params = { name: "AES-GCM", iv, additionalData: utf8.encode(context) };
      const cipher = await crypto.subtle.encrypt(params, key, plain);
      const out = new Uint8Array(iv.length + cipher.byteLength);
      out.set(iv);
      out.set(new Uint8Array(cipher), iv.length);
      return out;
    },
    open(context: string, data: Uint8Array<ArrayBuffer>) {
      const params = { name: "AES-GCM", iv: data.subarray(0, 12), additionalData: utf8.encode(context) };
      return crypto.subtle.decrypt(params, key, data.subarray(12));
    },
  };
}

export async function sealBytes(context: string, plain: ArrayBuffer | Uint8Array<ArrayBuffer>) {
  return (await deviceCipher()).seal(context, plain);
}

export async function openBytes(context: string, data: Uint8Array<ArrayBuffer>) {
  return (await deviceCipher()).open(context, data);
}

export async function seal(context: string, plain: string) {
  return toBase64(await sealBytes(context, utf8.encode(plain)));
}

// A single restore can read hundreds of records. WebKit may ask Keychain
// for access on each key load, including repeated denials. Share one read
// for this batch only. Writes still recheck the stored key independently.
export function deviceReader() {
  let cipher: ReturnType<typeof deviceCipher> | undefined;
  return async (context: string, sealed: string) => {
    const reader = await (cipher ??= deviceCipher());
    return new TextDecoder().decode(await reader.open(context, fromBase64(sealed)));
  };
}

export type DeviceReader = ReturnType<typeof deviceReader>;
export const open: DeviceReader = (context, sealed) => deviceReader()(context, sealed);
