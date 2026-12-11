// The hub this device is paired with, kept in local storage.

import type { Address } from "../lib/address";

export interface Pairing {
  hub: Address;
  token: string;
}

const KEY = "weft.pairing";

export function loadPairing(): Pairing | null {
  try {
    const stored = JSON.parse(localStorage.getItem(KEY) ?? "null");
    return stored?.hub?.host && stored.token ? stored : null;
  } catch {
    return null;
  }
}

export function savePairing(pairing: Pairing | null): void {
  if (pairing) localStorage.setItem(KEY, JSON.stringify(pairing));
  else localStorage.removeItem(KEY);
}
