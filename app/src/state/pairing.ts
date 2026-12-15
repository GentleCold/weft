// The hub this device is paired with, kept in local storage.

import { open, seal } from "../lib/credentials";

export interface Pairing {
  /** The relay the hub and its machines listen in: `wss://host`. */
  relay: string;
  token: string;
  privateKey?: string;
}

const KEY = "weft.pairing";

interface Profile {
  relay: string;
  token?: string;
  sealed?: string;
  id: string;
}

function profiles(): Profile[] {
  try {
    const stored = JSON.parse(localStorage.getItem(KEY) ?? "null");
    if (stored?.relay && (stored.sealed || stored.token)) return [{ id: "", ...stored }];
    return Array.isArray(stored) ? stored.filter((item) => typeof item?.id === "string" && item.relay && (item.sealed || item.token)) : [];
  } catch {
    return [];
  }
}

// One active pairing. Upgrading a device must not erase its other saved
// credentials. Leaving the current pairing reveals the next one for export.
const saved = profiles();
function persist(current?: Profile) {
  const remaining = saved.slice(1);
  if (current) remaining.unshift(current);
  if (remaining.length) localStorage.setItem(KEY, JSON.stringify(remaining));
  else localStorage.removeItem(KEY);
}
export const profileKey = (key: string) => saved[0]?.id ? `${key}.${saved[0].id}` : key;

const context = (entry: Profile) => JSON.stringify(["weft device v1", entry.id, entry.relay]);

async function protect(profile: Profile, pairing: Pairing) {
  const sealed = await seal(context(profile), JSON.stringify({ token: pairing.token, privateKey: pairing.privateKey }));
  return { relay: profile.relay, id: profile.id, sealed };
}

export async function loadPairing(): Promise<Pairing | null> {
  const current = saved[0];
  if (!current) return null;
  if (current.token) {
    const legacy = { relay: current.relay, token: current.token };
    try {
      const next = await protect(current, legacy);
      persist(next);
      saved[0] = next;
    } catch {
      // A legacy device with unavailable key storage can still reconnect.
    }
    return legacy;
  }
  const credentials = JSON.parse(await open(context(current), current.sealed!));
  return { relay: current.relay, token: credentials.token, privateKey: credentials.privateKey };
}

export async function pair(pairing: Pairing): Promise<void> {
  const id = Array.from(crypto.getRandomValues(new Uint32Array(4))).join("-");
  const current = await protect({ relay: pairing.relay, id }, pairing);
  persist(current);
  location.reload();
}

export function forgetHub(): void {
  for (const key of ["panes", "panel", "panelWidth", "sidebar", "rows", "bottom", "dock", "lower", "folded", "outbox", "pictures", "transfers"]) {
    localStorage.removeItem(profileKey(`weft.${key}`));
  }
  persist();
  location.reload();
}
