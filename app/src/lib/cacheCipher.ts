// Disposable records use authenticated binary envelopes. Bind every page
// to the current pairing, machine, conversation and slot. Opening the key
// once per operation keeps a long history off the IndexedDB request queue.
import { utf8 } from "./bytes";
import { deviceCipher } from "./credentials";

export type Sealed = Uint8Array<ArrayBuffer>;
const decode = new TextDecoder();

export async function cacheCipher(...scope: (string | number)[]) {
  const cipher = await deviceCipher();
  const prefix = "cache:" + JSON.stringify(scope) + ":";
  const seal = (key: string | number, data: Sealed) => cipher.seal(prefix + key, data);
  const open = (key: string | number, data: Sealed) => cipher.open(prefix + key, data);
  return {
    seal, open,
    write: (key: string | number, value: unknown) => seal(key, utf8.encode(JSON.stringify(value))),
    read: async <T>(key: string | number, data: Sealed): Promise<T> => JSON.parse(decode.decode(await open(key, data))),
  };
}
export type Cipher = Awaited<ReturnType<typeof cacheCipher>>;

// Limit concurrent WebCrypto work and transient plain buffers. Preserve
// order when native completions arrive out of order.
export async function batches<T, U>(rows: T[], map: (row: T) => Promise<U>, needed?: () => boolean) {
  const out: U[] = [];
  let start = performance.now();
  for (let i = 0; i < rows.length; i += 16) {
    // Some WebViews resolve many WebCrypto promises in one task. Leave
    // room for input, paint and live messages between decoding batches.
    if (performance.now() - start > 6) {
      if (typeof scheduler !== "undefined" && scheduler.yield) await scheduler.yield();
      else await new Promise<void>((resume) => window.setTimeout(resume));
      start = performance.now();
    }
    if (needed && !needed()) throw new DOMException("View closed", "AbortError");
    out.push(...await Promise.all(rows.slice(i, i + 16).map(map)));
  }
  return out;
}
