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
  name: string;
}

function profiles(): Profile[] {
  try {
    const stored = JSON.parse(localStorage.getItem(KEY) ?? "null");
    if (stored?.relay && stored.token) return [{ ...stored, id: "", name: "Hub 1" }];
    return Array.isArray(stored) ? stored.filter((item) => typeof item?.id === "string" && item.relay && (item.sealed || item.token)) : [];
  } catch {
    return [];
  }
}

const saved = profiles();
export const hubs = saved.map(({ id, name, relay }) => ({ id, name, relay }));
export const profileKey = (key: string) => saved[0]?.id ? `${key}.${saved[0].id}` : key;

const context = (entry: Profile) => JSON.stringify(["weft device v1", entry.id, entry.relay]);

async function protect(profile: Profile, pairing: Pairing) {
  const sealed = await seal(context(profile), JSON.stringify({ token: pairing.token, privateKey: pairing.privateKey }));
  return { relay: profile.relay, id: profile.id, name: profile.name, sealed };
}

export async function loadPairing(): Promise<Pairing | null> {
  const current = saved[0];
  if (!current) return null;
  if (current.token) {
    const legacy = { relay: current.relay, token: current.token };
    try {
      const next = await protect(current, legacy);
      localStorage.setItem(KEY, JSON.stringify([next, ...saved.slice(1)]));
      saved[0] = next;
    } catch {
      // A legacy device with unavailable key storage can still reconnect.
    }
    return legacy;
  }
  const credentials = JSON.parse(await open(context(current), current.sealed!));
  return { relay: current.relay, token: credentials.token, privateKey: credentials.privateKey };
}

function select(profile: Profile): void {
  const next = [profile, ...saved.filter((entry) => entry.id !== profile.id)];
  localStorage.setItem(KEY, JSON.stringify(next));
  location.reload();
}

export function switchHub(id: string): void {
  const profile = saved.find((entry) => entry.id === id);
  if (profile) select(profile);
}

export async function addHub(pairing: Pairing, label: string): Promise<void> {
  let known: Profile | undefined;
  for (const entry of saved) {
    if (entry.relay !== pairing.relay) continue;
    try {
      const token = entry.token ?? JSON.parse(await open(context(entry), entry.sealed!)).token;
      if (token === pairing.token) {
        known = entry;
        break;
      }
    } catch {
      // Keep an unreadable profile separate from a newly paired device.
    }
  }
  let index = 1;
  while (saved.some((entry) => entry.name === `Hub ${index}`)) index++;
  const name = label.trim() || known?.name || `Hub ${index}`;
  const id = known?.id ?? Array.from(crypto.getRandomValues(new Uint32Array(4))).join("-");
  select(await protect({ relay: pairing.relay, name, id }, pairing));
}

export function forgetHub(): void {
  for (const key of ["panes", "panel", "rows", "bottom", "dock", "lower", "folded", "outbox", "pictures", "transfers"]) {
    localStorage.removeItem(profileKey(`weft.${key}`));
  }
  if (saved.length > 1) localStorage.setItem(KEY, JSON.stringify(saved.slice(1)));
  else localStorage.removeItem(KEY);
  location.reload();
}
