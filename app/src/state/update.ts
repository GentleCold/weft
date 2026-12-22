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
export const checkedVersion = () => eligible(checked());

export async function checkClient() {
  const installed = own() || await clientVersion || await appVersion();
  if (!installed) throw new Error("Missing client version");
  setOwn(installed);
  const suggested = announcement();
  const version = await checkVersion(suggested);
  if (newer(suggested, version)) setMissing(suggested);
  if (!eligible(version) || newer(installed, version)) throw new Error("Stale release manifest");
  setChecked((old) => !old || newer(version, old) ? version : old);
}

// Keep the highest observed client offer across reconnects. Server upgrades
// still use the release announced by the currently connected Hub.
const announcement = createMemo((prior = ""): string => {
  const version = hub.release?.version ?? "";
  const known = prior === missing() ? "" : prior;
  return version !== missing() && newer(version, known || "0.0.0") ? version : known;
});

export function appUpdate(): string {
  const announced = eligible(announcement());
  const direct = checkedVersion();
  const latest = !direct || newer(announced, direct) ? announced : direct;
  return newer(latest, own()) ? latest : "";
}

/** The Worker is deployed separately with cf. */
export function behind() {
  const latest = hub.release?.version ?? "";
  return hub.machines.filter((machine) => machine.endpoint && newer(latest, machine.version))
    .map(({ name, id, version, online }) => ({ name, machineId: id, version, online }));
}
