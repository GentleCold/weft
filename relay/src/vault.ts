// The SQL table contains opaque record ids and authenticated ciphertext.
// Associate each key with its record to detect swapped rows.
const utf8 = new TextEncoder();
const decoder = new TextDecoder();

export function bytes(hex: string): Uint8Array {
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error("missing Worker encryption key");
  return Uint8Array.from(hex.match(/../g)!, (pair) => parseInt(pair, 16));
}

export function hex(data: Uint8Array): string {
  return Array.from(data, (n) => n.toString(16).padStart(2, "0")).join("");
}

export const random = (length = 16) => hex(crypto.getRandomValues(new Uint8Array(length)));
export const digest = async (text: string) => hex(new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode(text))));

export class Vault {
  private readonly key: Promise<CryptoKey>;
  private readonly sql: SqlStorage;
  constructor(private storage: DurableObjectStorage, key: string) {
    this.key = crypto.subtle.importKey("raw", bytes(key), "AES-GCM", false, ["encrypt", "decrypt"]);
    this.sql = storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS records(id TEXT PRIMARY KEY, sealed BLOB NOT NULL)");
  }

  private params(id: string, iv: Uint8Array) {
    return { name: "AES-GCM", iv, additionalData: utf8.encode("weft state v1/" + id) };
  }

  async *entries<T>() {
    const keys = this.sql.exec<{ id: string }>(
      "SELECT id FROM records WHERE id NOT IN ('accounts', 'release', 'operations', 'machine_order') " +
      "AND id NOT GLOB 'providers-*' AND id NOT GLOB 'inbox-*' AND id NOT GLOB 'games-*'",
    ).toArray();
    for (let i = 0; i < keys.length; i += 32) {
      const rows = await Promise.all(keys.slice(i, i + 32).map(({ id }) => this.read<T>(id)));
      for (const row of rows) if (row) yield row;
    }
  }

  async read<T>(id: string): Promise<T | undefined> {
    const row = this.sql.exec<{ sealed: ArrayBuffer }>("SELECT sealed FROM records WHERE id = ?", id).toArray()[0];
    if (!row) return;
    const data = new Uint8Array(row.sealed);
    const plain = await crypto.subtle.decrypt(this.params(id, data.subarray(0, 12)), await this.key, data.subarray(12));
    return JSON.parse(decoder.decode(plain));
  }

  async write(records: Map<string, unknown>, beforeCommit?: () => void): Promise<void> {
    const key = await this.key;
    const sealed = await Promise.all(Array.from(records, async ([id, record]) => {
      if (record === undefined) return [id, null] as const;
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const cipher = await crypto.subtle.encrypt(this.params(id, iv), key, utf8.encode(JSON.stringify(record)));
      const data = new Uint8Array(12 + cipher.byteLength);
      data.set(iv);
      data.set(new Uint8Array(cipher), 12);
      return [id, data.buffer] as const;
    }));
    // The control socket or an approval can expire while encrypting.
    beforeCommit?.();
    this.storage.transactionSync(() => {
      for (const [id, value] of sealed) {
        if (value) this.sql.exec("INSERT OR REPLACE INTO records (id, sealed) VALUES (?, ?)", id, value);
        else this.sql.exec("DELETE FROM records WHERE id = ?", id);
      }
    });
  }

  async put(id: string, value: unknown): Promise<void> {
    await this.write(new Map([[id, value]]));
  }
}
