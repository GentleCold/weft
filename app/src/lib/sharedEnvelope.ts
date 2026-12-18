// Canonical input for the sender, the receiving clients and the Hub.
import type { SharedMessage } from "../proto";

export const SHARED_PART = 1 << 20;
export const SHARED_BODY = 24 << 10;

export function sharedProof(hub: string, message: Omit<SharedMessage, "signature">) {
  const { id, sender, ephemeral, keys, body, parts } = message;
  return JSON.stringify(["weft shared envelope v1", hub, id, sender, ephemeral, keys, body, parts]);
}
