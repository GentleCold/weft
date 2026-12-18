// One sealed device record, scoped by a random id so caches never cross pairings.
import { createSignal } from "solid-js";
import type { Membership } from "../lib/link";
import { clearEnrollment, control, verifyDomain } from "../lib/cloud";
import { open, prepareDevice, seal } from "../lib/credentials";
import { workerAddress } from "../lib/pairing";

export interface Pairing {
  relay: string;
  token: string;
  privateKey: string;
  membership?: Membership;
}

interface Profile {
  relay: string;
  sealed: string;
  id: string;
  replacing?: string;
  discard?: boolean;
}

const KEY = "weft.pairing";
function records(): Profile[] {
  try {
    const entries = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    if (Array.isArray(entries)) return entries;
  } catch { /* An unreadable record cannot authorize a connection. */ }
  return [];
}

// Never silently fall through to another device identity on sign-out.
function sealedProfile(record: Profile): boolean {
  if (!record?.sealed || !record.id || typeof record.id !== "string") return false;
  try {
    const url = new URL(record.relay);
    return /^\/[a-f0-9]{32}$/.test(url.pathname) && workerAddress(url.origin) + url.pathname === record.relay;
  } catch { return false; }
}
const [entry, ...rest] = records();
const saved = entry && sealedProfile(entry) ? entry : undefined;
export function currentProfile(active = records()[0]): boolean {
  return active?.id === entry?.id && active?.sealed === entry?.sealed;
}
const [other, setOther] = createSignal(rest.filter(sealedProfile));
export const recoverable = () => other().map(({ id, relay }) => ({ id, domain: new URL(relay).host }));
export const replacing = () => recoverable().find((one) => one.id === saved?.replacing);
export const profileKey = (key: string) => saved ? `${key}.${saved.id}` : key;
// Neither a DNS name nor a WAF path proves Hub continuity.
const receipts = (id: string) => "weft.transfers." + id;
export const receiptStore = saved ? receipts(saved.id) : "unpaired";
const membershipKey = (id: string) => "weft.membership." + id;

async function membership(id: string, read = open): Promise<Membership | undefined> {
  const key = membershipKey(id);
  const body = localStorage.getItem(key);
  return body ? JSON.parse(await read(key, body)) : undefined;
}

const context = (entry: Pick<Profile, "id" | "relay">) => JSON.stringify(["weft device v1", entry.id, entry.relay]);

async function identity(profile: Profile, read = open): Promise<Pairing> {
  const { token, privateKey } = JSON.parse(await read(context(profile), profile.sealed));
  if (!/^[a-f0-9]{64}$/.test(token) || !/^[a-f0-9]{64}$/.test(privateKey)) throw new Error("invalid device identity");
  return { relay: profile.relay, token, privateKey };
}

export async function loadPairing(read = open): Promise<Pairing | null> {
  return saved ? { ...await identity(saved, read), membership: await membership(saved.id, read) } : null;
}

// A second window may have paired, signed out or selected a different
// profile while this one was awaiting approval. Never write its old list.
async function select(next: Profile | null, recovering = false) {
  const write = () => {
    const [active, ...held] = records();
    if (!currentProfile(active)) {
      location.reload();
      throw new Error("device changed in another window");
    }
    const remaining = held.filter(sealedProfile);
    if (recovering && next) {
      const index = remaining.findIndex((p) => p.id === next.id && p.sealed === next.sealed);
      if (index === -1 || leavePending()) throw new Error("unknown identity");
      remaining.splice(index, 1);
      delete next.replacing;
      delete next.discard;
    } else if (saved && next) {
      next.replacing = saved.id;
    }
    // The Hub may already have committed the identity even if welcome
    // never arrived. A retry or rollback must keep both sealed records.
    if (saved && next) {
      const { id, relay, sealed } = saved;
      remaining.unshift({ id, relay, sealed });
    }
    if (next || remaining.length) localStorage.setItem(KEY, JSON.stringify([next, ...remaining]));
    else localStorage.removeItem(KEY);
  };
  if (navigator.locks) await navigator.locks.request(KEY, write);
  else write();
}

// A verified host change preserves the profile, including drafts, offline
// messages and the encrypted receipts of interrupted project transfers.
export async function bindDomain(origin: string, ready: () => boolean) {
  if (!saved || leavePending()) return false;
  const relay = origin + new URL(saved.relay).pathname;
  const { token, privateKey } = await identity(saved);
  if (!await verifyDomain(relay, privateKey, token) || !ready()) return false;
  const next = { ...saved, relay };
  next.sealed = await seal(context(next), JSON.stringify({ token, privateKey }));
  await identity(next);
  const commit = () => {
    const [current, ...held] = records();
    if (!ready() || leavePending() || !currentProfile(current)) return false;
    localStorage.setItem(KEY, JSON.stringify([next, ...held]));
    location.reload();
    return true;
  };
  return navigator.locks ? navigator.locks.request(KEY, commit) : commit();
}

export async function recoverDevice(id: string) {
  const next = other().find((one) => one.id === id);
  if (!next || leavePending()) throw new Error("unknown identity");
  await identity(next);
  await select(next, true);
  location.reload();
}

export async function pair({ relay, token, privateKey }: Pairing, attempt?: string, discard = false): Promise<void> {
  if (!attempt && !saved) await prepareDevice();
  const id = crypto.randomUUID();
  const sealed = await seal(context({ relay, id }), JSON.stringify({ token, privateKey }));
  const next = { id, relay, sealed, discard: saved && discard || undefined };
  await identity(next);
  await select(next);
  if (attempt) clearEnrollment(attempt);
  location.reload();
}

// A live editor owns its draft until the page closes or the edit is
// acknowledged. Signing out needs exclusive access to the whole profile.
export function reserve(name: string, mode: LockMode = "exclusive", wait = false): Promise<(() => Promise<void>) | undefined> {
  if (!navigator.locks) return Promise.resolve(async () => {});
  return new Promise((resolve, reject) => {
    const released: Promise<void> = navigator.locks.request(profileKey(name), { mode, ifAvailable: !wait }, (lock) => {
      if (!lock) return resolve(undefined);
      return new Promise<void>((done) => resolve(() => { done(); return released; }));
    });
    void released.catch(reject);
  });
}

const intent = profileKey("weft.leaving");
export const leavePending = () => saved && localStorage.getItem(intent);
export function recordLeave(state: "request" | "cleanup" | null) {
  if (state) localStorage.setItem(intent, state);
  else localStorage.removeItem(intent);
}

// Replacement cleanup copies receipts under the same lock. Either its
// copy is visible here, or it observes the leave intent and keeps the source.
export async function beginLeave(): Promise<boolean> {
  const commit = () => {
    if (!currentProfile()) throw new Error("device changed");
    if (leavePending()) return true;
    if (localStorage.getItem(receiptStore) !== null) return false;
    recordLeave("request");
    return true;
  };
  return navigator.locks ? navigator.locks.request(KEY, commit) : commit();
}

export function erasePreferences(id = saved?.id) {
  if (!id) return;
  for (const key of Object.keys(localStorage)) {
    if (key !== intent && key.startsWith("weft.") && key.endsWith("." + id)) localStorage.removeItem(key);
  }
}

// Copy only after an authenticated welcome from the same Hub. A full
// disk may interrupt the operation, so an equal sealed copy is a retry.
async function copyReceipts(id: string) {
  const source = receipts(id);
  const before = localStorage.getItem(source);
  if (!before) return;
  const existing = localStorage.getItem(receiptStore);
  const moved: Record<string, string> = JSON.parse(existing ?? "{}");
  for (const [key, cipher] of Object.entries<string>(JSON.parse(before))) {
    const data = await open(source + key, cipher);
    if (!Object.hasOwn(moved, key)) moved[key] = await seal(receiptStore + key, data);
    else if (await open(receiptStore + key, moved[key]) !== data) throw new Error("transfer conflict");
  }
  if (localStorage.getItem(source) !== before || localStorage.getItem(receiptStore) !== existing) {
    throw new Error("transfers changed");
  }
  localStorage.setItem(receiptStore, JSON.stringify(moved));
}

// Ask the new identity for the registry. Never send another profile's
// credentials to an endpoint, even when its address looks identical.
export async function finishReplacement(now: Membership, remove: (id: string) => Promise<void>) {
  if (!saved || leavePending()) return;
  const key = membershipKey(saved.id);
  if (!localStorage.getItem(key)) {
    const sealed = await seal(key, JSON.stringify(now));
    if (!currentProfile() || leavePending()) return;
    localStorage.setItem(key, sealed);
  }
  if (!saved.replacing) return;
  const previous = other().find((one) => one.id === saved.replacing);
  let retired = false;
  let lost = false;
  if (previous) {
    const prior = await membership(previous.id).catch(() => undefined);
    if (prior?.hub_id === now.hub_id) {
      const active = await identity(saved);
      const reply = await control(active.relay, active.privateKey, { type: "devices", token: active.token });
      if (reply.type !== "devices" || !reply.devices.some((d) => d.current && d.id === now.device_id)) return;
      retired = !reply.devices.some((d) => d.id === prior.device_id);
    } else if (saved.discard) {
      // An explicit discard also covers recovery after local key loss.
      await identity(previous).catch((error) => {
        lost = error instanceof DOMException && error.name === "OperationError";
      });
    }
  }
  const commit = async () => {
    const [current, ...held] = records();
    if (leavePending() || !current?.replacing || !currentProfile(current) || current.replacing !== saved.replacing) return;
    if ((retired || lost) && previous) {
      const index = held.findIndex((p) => p?.id === previous.id && p.sealed === previous.sealed);
      if (index === -1) return;
      await identity(current);
      if (retired) await copyReceipts(previous.id);
      await remove(previous.id);
      erasePreferences(previous.id);
      held.splice(index, 1);
    }
    delete current.replacing;
    delete current.discard;
    localStorage.setItem(KEY, JSON.stringify([current, ...held]));
    delete saved.replacing;
    setOther(held.filter(sealedProfile));
  };
  if (navigator.locks) await navigator.locks.request(KEY, commit);
  else await commit();
}

export async function forgetHub(): Promise<void> {
  await select(null);
  recordLeave(null);
  location.reload();
}
