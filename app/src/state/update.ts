// A direct client check must not change the target of a server upgrade.

import { createMemo, createSignal } from "solid-js";

import { appVersion, checkVersion, clientVersion, newer } from "../lib/update";
import { hub } from "./hub";

const [own, setOwn] = createSignal("");
void clientVersion.then(setOwn);

/** This app's version; "" in a browser. */
export const ownVersion = own;

const [checked, setChecked] = createSignal("");
const [missing, setMissing] = createSignal<string[]>([]);

// Retain the preceding offer until the next announcement can be confirmed.
// Server upgrades still use the release announced by the current Hub.
const announcements = createMemo((prior: string[] = []): string[] => {
  const version = hub.release?.version ?? "";
  if (!newer(version, "0.0.0")) return prior;
  return [version, ...prior.filter((item) => item !== version)].slice(0, 2);
});

// A reconnect can overtake either a cached check or a download in flight.
export const eligible = (version: string) => newer(hub.version, version) ? "" : version;
export const checkedVersion = () => eligible(checked());

export async function checkClient() {
  const installed = own() || await clientVersion || await appVersion();
  if (!installed) throw new Error("Missing client version");
  setOwn(installed);
  // Retry every unconfirmed hint, including temporary network failures.
  const hints = [...new Set([hub.version, checked(), ...announcements()])].filter((v) => newer(v, installed));
  const [latest, unavailable, invalid] = await checkVersion(hints).catch((error) => {
    const prior = checkedVersion();
    if (newer(prior, installed)) setMissing((old) => hints.filter((v) => old.includes(v) || newer(v, prior)));
    throw error;
  });
  const prior = checkedVersion();
  // A malformed response cannot establish a new offer. It also cannot
  // disprove a version confirmed by a previous successful check.
  const retain = unavailable.includes(prior) || invalid.includes(prior);
  const version = retain && (!latest || newer(prior, latest)) ? prior : latest ?? "";
  // A transient check cannot revoke the only existing offer or revive a
  // missing tag. Prefer a verified upgrade when one is available.
  setMissing((previous) => hints.filter((v) => v !== latest && (
    previous.includes(v) || (!latest || newer(v, latest)) && !unavailable.includes(v) ||
    newer(v, version) && newer(eligible(version), installed)
  )));
  if (!latest) {
    setChecked(version);
    throw new Error("Incomplete release check");
  }
  if (!eligible(version) || newer(installed, version)) {
    setChecked("");
    throw new Error("Stale release manifest");
  }
  setChecked(version);
  if (unavailable.length || invalid.length) throw new Error("Incomplete release check");
  return version;
}

export function appUpdate(): string {
  let latest = checkedVersion();
  for (const version of announcements()) {
    if (eligible(version) && !missing().includes(version) && newer(version, latest || own())) latest = version;
  }
  return newer(latest, own()) ? latest : "";
}

/** The Worker is deployed separately with cf. */
export function behind() {
  const latest = hub.release?.version ?? "";
  return hub.machines.filter((machine) => machine.endpoint && newer(latest, machine.version))
    .map(({ name, id, version, online }) => ({ name, machineId: id, version, online }));
}
