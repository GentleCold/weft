// What is older than the newest release the hub knows of: this app, the
// hub, the machines.

import { createSignal } from "solid-js";

import { clientVersion, newer } from "../lib/update";
import type { Release } from "../proto";
import { hub } from "./hub";

const [own, setOwn] = createSignal("");
void clientVersion.then(setOwn);

/** This app's version; "" in a browser. */
export const ownVersion = own;

/** The newest release, when this app is older than it. */
export function appUpdate(): Release | null {
  return hub.release && newer(hub.release.version, own()) ? hub.release : null;
}

/** The Worker is deployed separately with cf. */
export function behind() {
  const latest = hub.release?.version ?? "";
  return hub.machines.filter((machine) => machine.endpoint && newer(latest, machine.version))
    .map(({ name, id, version }) => ({ name, machineId: id, version, command: "weftd update" }));
}
