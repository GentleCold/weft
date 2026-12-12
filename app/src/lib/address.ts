// Where the hub and the daemons listen. Users type or paste a hub address in
// many shapes; everything else is derived from it.

import { DEFAULT_HUB_PORT } from "../proto";

export interface Address {
  host: string;
  port: number;
}

/** Accepts `host`, `host:port` and pasted URLs such as `ws://host:port/ws`. */
export function parseAddress(input: string): Address | null {
  const bare = input
    .trim()
    .replace(/^[a-z]+:\/\//i, "")
    .replace(/\/.*$/, "");
  const [host, port = String(DEFAULT_HUB_PORT)] = bare.split(":");
  const number = Number(port);
  if (!host || !Number.isInteger(number) || number < 1 || number > 65535) return null;
  return { host, port: number };
}

/** A relay as it is shown and typed: without `wss://`, which is what every
 *  relay but one on a developer's machine starts with. "" for none. */
export function bareRelay(relay: string | undefined): string {
  return relay?.replace(/^wss:\/\//, "") ?? "";
}

export function wsUrl(address: Address): string {
  return `ws://${address.host}:${address.port}/ws`;
}
