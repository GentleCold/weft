// A direct client check must not change the target of a server upgrade.

import { createSignal } from "solid-js";

import { appVersion, checkVersion, clientVersion, newer } from "../lib/update";
import { hub } from "./hub";

const [own, setOwn] = createSignal("");
void clientVersion.then(setOwn);

/** This app's version; "" in a browser. */
export const ownVersion = own;

const [checked, setChecked] = createSignal("");

// A check made before pairing can predate the connected deployment.
export const checkedVersion = () => newer(hub.version, checked()) ? "" : checked();

export async function checkClient() {
  if (!own()) {
    const current = await clientVersion || await appVersion();
    if (!current) throw new Error("Missing client version");
    setOwn(current);
  }
  const version = await checkVersion();
  if (newer(hub.version, version)) throw new Error("Stale release manifest");
  setChecked((old) => !old || newer(version, old) ? version : old);
}

/** A delayed Hub announcement or cached manifest must not roll back an offer. */
export function appUpdate(): string {
  const announced = hub.release?.version ?? "";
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
