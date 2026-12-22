// A direct client check must not change the target of a server upgrade.

import { createMemo, createSignal } from "solid-js";

import { appVersion, checkVersion, clientVersion, newer } from "../lib/update";
import { hub } from "./hub";

const [own, setOwn] = createSignal("");
void clientVersion.then(setOwn);

/** This app's version; "" in a browser. */
export const ownVersion = own;

const [checked, setChecked] = createSignal("");
const [missing, setMissing] = createSignal("");

// Both pre-pair checks and retained announcements can predate a reconnect.
export const eligible = (version: string) => newer(hub.version, version) ? "" : version;
const available = (version: string) => version === missing() ? "" : eligible(version);
const highest = (a: string, b: string) => newer(a, b || "0.0.0") ? a : b;
export const checkedVersion = () => available(checked());

export async function checkClient() {
  const installed = own() || await clientVersion || await appVersion();
  if (!installed) throw new Error("Missing client version");
  setOwn(installed);
  // Ask again even for a suppressed announcement. Native code returns a
  // lower version only when the pinned manifest itself returned 404.
  const suggested = highest(announcement(), checked());
  const version = await checkVersion(suggested);
  const absent = newer(suggested, version);
  setMissing(absent ? suggested : "");
  if (absent && suggested === checked()) setChecked("");
  if (!eligible(version) || newer(installed, version)) throw new Error("Stale release manifest");
  setChecked((old) => old === suggested ? version : highest(version, old));
}

// Keep the highest observed client offer across reconnects. Server upgrades
// still use the release announced by the currently connected Hub.
const announcement = createMemo((prior = ""): string => {
  const version = hub.release?.version ?? "";
  return highest(version, prior === missing() ? "" : prior);
});

export function appUpdate(): string {
  const latest = highest(available(announcement()), checkedVersion());
  return newer(latest, own()) ? latest : "";
}

/** The Worker is deployed separately with cf. */
export function behind() {
  const latest = hub.release?.version ?? "";
  return hub.machines.filter((machine) => machine.endpoint && newer(latest, machine.version))
    .map(({ name, id, version, online }) => ({ name, machineId: id, version, online }));
}
