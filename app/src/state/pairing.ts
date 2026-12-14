// The hub this device is paired with, kept in local storage.

export interface Pairing {
  /** The relay the hub and its machines listen in: `wss://host`. */
  relay: string;
  token: string;
}

const KEY = "weft.pairing";

interface Profile extends Pairing {
  id: string;
  name: string;
}

function profiles(): Profile[] {
  try {
    const stored = JSON.parse(localStorage.getItem(KEY) ?? "null");
    if (stored?.relay && stored.token) return [{ ...stored, id: "", name: "Hub 1" }];
    return Array.isArray(stored) ? stored.filter((item) => typeof item?.id === "string" && item.relay && item.token) : [];
  } catch {
    return [];
  }
}

const saved = profiles();
export const hubs = saved.map(({ id, name, relay }) => ({ id, name, relay }));
export const profileKey = (key: string) => saved[0]?.id ? `${key}.${saved[0].id}` : key;

export function loadPairing(): Pairing | null {
  const current = saved[0];
  return current ? { relay: current.relay, token: current.token } : null;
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

export function addHub(pairing: Pairing, label: string): void {
  const known = saved.find((entry) => entry.token === pairing.token && entry.relay === pairing.relay);
  let index = 1;
  while (saved.some((entry) => entry.name === `Hub ${index}`)) index++;
  const name = label.trim() || known?.name || `Hub ${index}`;
  const id = known?.id ?? Array.from(crypto.getRandomValues(new Uint32Array(4))).join("-");
  select({ ...pairing, name, id });
}

export function forgetHub(): void {
  for (const key of ["panes", "panel", "rows", "bottom", "dock", "lower", "folded", "outbox", "pictures"]) {
    localStorage.removeItem(profileKey(`weft.${key}`));
  }
  if (saved.length > 1) localStorage.setItem(KEY, JSON.stringify(saved.slice(1)));
  else localStorage.removeItem(KEY);
  location.reload();
}
