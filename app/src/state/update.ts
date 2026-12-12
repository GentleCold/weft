// What is older than the newest release the hub knows of: this app, the
// hub, the machines.

import { createSignal } from "solid-js";

import { newer } from "../lib/update";
import { appVersion } from "../lib/version";
import { hub } from "./hub";

const [own, setOwn] = createSignal("");
void appVersion().then(setOwn);

/** This app's version; "" in a browser. */
export const ownVersion = own;

/** The newest release, when this app is older than it. */
export function appUpdate(): { version: string; page: string; apk: string } | null {
  return hub.release && newer(hub.release.version, own()) ? hub.release : null;
}

/** The hub and the machines that are older than the newest release, each
 *  with the command that updates it where it runs. */
export function behind(): { name: string; version: string; command: string }[] {
  const latest = hub.release?.version ?? "";
  return [
    { name: "Hub", version: hub.version, command: "weft-hub update" },
    ...hub.machines.map((machine) => ({ name: machine.name, version: machine.version, command: "weftd update" })),
  ].filter((entry) => newer(latest, entry.version));
}
