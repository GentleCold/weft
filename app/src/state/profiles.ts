import type { ProfileAction, Reply } from "../proto";
import { t } from "../strings";
import { targetOfMachine } from "./hub";
import { ask } from "./sessions";

export async function profiles<K extends Reply["kind"]>(machineId: string, change: ProfileAction, expect: K) {
  const target = targetOfMachine(machineId);
  if (!target) throw new Error(t.link.machineOffline);
  return ask(target, { kind: "profiles", change }, expect);
}

export async function providerModels(machineId: string, id: string) {
  return (await profiles(machineId, { action: "models", id }, "provider_models")).models;
}
