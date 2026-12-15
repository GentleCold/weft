// The hub this device is paired with, kept in local storage.

import { clearEnrollment, control } from "../lib/cloud";
import { open, seal } from "../lib/credentials";

export interface Pairing {
  /** The Worker address, including the Hub path for signed cloud profiles. */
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

export const previousRelay = saved[1]?.relay;
export function previousPairing() {
  if (!previousRelay) return;
  localStorage.setItem(KEY, JSON.stringify([...saved.slice(1), saved[0]]));
  location.reload();
}

export async function pair(pairing: Pairing, attempt?: string): Promise<void> {
  const id = Array.from(crypto.getRandomValues(new Uint32Array(4))).join("-");
  const current = await protect({ relay: pairing.relay, id }, pairing);
  // Rejection (including a version mismatch) never destroys a potentially
  // irreplaceable trusted key. A previous profile remains available on leave.
  localStorage.setItem(KEY, JSON.stringify([current, ...saved]));
  if (attempt) clearEnrollment(attempt);
  location.reload();
}

export async function upgradePath(pairing: Pairing, prefix: string): Promise<void> {
  const current = saved[0];
  if (!current || !pairing.privateKey || current.relay !== pairing.relay ||
    new URL(current.relay).pathname !== "/" || !/^[a-f0-9]{32}$/.test(prefix)) throw new Error("invalid path");
  const relay = new URL(current.relay).origin + "/" + prefix;
  const reply = await control(relay, pairing.privateKey, { type: "resume_device", token: pairing.token });
  if (reply.type !== "registered" || reply.role !== "client") throw new Error("device not found");
  persist(await protect({ ...current, relay }, pairing));
  location.reload();
}

export function forgetHub(): void {
  for (const key of ["panes", "panel", "panelWidth", "sidebar", "rows", "bottom", "dock", "lower", "folded", "outbox", "pictures", "transfers"]) {
    localStorage.removeItem(profileKey(`weft.${key}`));
  }
  persist();
  location.reload();
}
