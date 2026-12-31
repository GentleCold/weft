// Canonical input for the sender, the receiving clients and the Hub.
import type { GameSlot, SharedMessage } from "../proto";

export const SHARED_PART = 1 << 20;
export const SHARED_BODY = 24 << 10;

export const GAME_BODY = 512 << 10;
export const gameScope = (hub: string, slot: GameSlot, previous: string | null) =>
  JSON.stringify(["weft game v1", hub, slot, previous]);

export function sharedProof(hub: string, message: Omit<SharedMessage, "signature">) {
  const { id, sender, ephemeral, keys, body, parts } = message;
  return JSON.stringify(["weft shared envelope v1", hub, id, sender, ephemeral, keys, body, parts]);
}
