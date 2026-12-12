// The hub this device is paired with, kept in local storage.

export interface Pairing {
  /** The relay the hub and its machines listen in: `wss://host`. */
  relay: string;
  token: string;
}

const KEY = "weft.pairing";

export function loadPairing(): Pairing | null {
  try {
    const stored = JSON.parse(localStorage.getItem(KEY) ?? "null");
    return stored?.relay && stored.token ? { relay: stored.relay, token: stored.token } : null;
  } catch {
    return null;
  }
}

export function savePairing(pairing: Pairing | null): void {
  if (pairing) localStorage.setItem(KEY, JSON.stringify(pairing));
  else localStorage.removeItem(KEY);
}
