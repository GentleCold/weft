import { sha256 } from "@noble/hashes/sha2.js";

import { chunkSize, reader, type Source, writer } from "../lib/archives";
import { fromBase64, toBase64, utf8 } from "../lib/bytes";
import type { Reply, SpaceIndex, Transfer } from "../proto";
import { t } from "../strings";
import { checkIndexSize, emptyMachines, executing, hub, portableSpaces, restoreSpace, targetOfMachine } from "./hub";
import { ask, DaemonError, draftsSynced, writeBlock } from "./sessions";

// A restore may already be durable even when the last acknowledgement
// was lost. Keep the destination and retry only its signed receipt.
export class CheckInstallation extends Error {}

interface Entry {
  name: string;
  space: SpaceIndex;
  start: number;
  bytes: number;
  digest: string;
  proof: string;
  skipped: number;
  omitted: number;
}
type Report = (name: string, fraction: number) => void;

function machine(id: string, space: SpaceIndex) {
  // Hash the original index, never the copy with destination paths and ids.
  const index = toBase64(sha256(utf8.encode(JSON.stringify(space))));
  const target = targetOfMachine(id);
  if (!target || !hub.machines.find((m) => m.id === id)?.online) throw new Error(t.link.machineOffline);
  const query = (action: Transfer) => ({ kind: "archive", action, index } as const);
  const send = <K extends Reply["kind"]>(action: Transfer, expected: K) => ask(target, query(action), expected);
  return { send, target, query };
}

export const revokedMachines = () => hub.machines.filter((m) => !m.endpoint);

function availableSpaces() {
  const excluded = new Set(revokedMachines().map((m) => m.id));
  return portableSpaces().filter(({ space }) => !excluded.has(space.machine_id));
}

export async function backup(report: Report) {
  const spaces = availableSpaces();
  if (!spaces.length || !draftsSynced() || spaces.some(({ space }) =>
    space.sessions.some(executing))) {
    throw new Error(t.backup.busy);
  }
  for (const { space } of spaces) checkIndexSize(space);
  const index: Entry[] = [];
  const output = await writer();
  try {
    for (const { name, space } of spaces) {
      report(name, 0);
      const { send } = machine(space.machine_id, space);
      const { id, bytes, digest, skipped, omitted, proof } = await send({
        step: "prepare_archive", space: JSON.stringify(space),
      }, "project_snapshot");
      try {
        if (!proof) throw new Error(t.backup.damaged);
        index.push({ name, space, bytes, digest, proof, start: output.position(), skipped, omitted });
        const hash = sha256.create();
        for (let offset = 0; offset < bytes; offset += chunkSize) {
          const reply = await send({ step: "read", id, offset }, "project_chunk");
          const block = fromBase64(reply.data);
          if (block.length !== Math.min(chunkSize, bytes - offset)) throw new Error(t.backup.damaged);
          hash.update(block);
          await output.append(block);
          report(name, (offset + block.length) / bytes);
        }
        if (toBase64(hash.digest()) !== digest) throw new Error(t.backup.damaged);
      } finally {
        void send({ step: "cancel", id }, "transferred").catch(() => {});
      }
    }
    if (JSON.stringify(spaces) !== JSON.stringify(availableSpaces())) throw new Error(t.backup.changed);
    const path = await output.finish(index);
    return { path, omitted: index.reduce((sum, entry) => sum + entry.omitted, 0),
      skipped: index.reduce((sum, entry) => sum + entry.skipped, 0) };
  } catch (error) {
    await output.cancel();
    throw error;
  }
}

// Match the sealed catalog without modifying the bytes covered by the backup proof.
export function restoredPresets(space: SpaceIndex) {
  if (!space.presets.some((p) => "native_auth" in p)) return space.presets;
  const first = new Map<string, typeof space.presets[number]>();
  for (const p of space.presets) {
    const key = JSON.stringify([p.cli, p.env_id]);
    const prev = first.get(key);
    if (!prev || p.created_at < prev.created_at || p.created_at === prev.created_at && p.id < prev.id) first.set(key, p);
  }
  return [...first.values()];
}

export async function inspect(file: Source, recovery = "") {
  const archive = await reader(file, recovery);
  const entries = archive.index as Entry[];
  if (!Array.isArray(entries) || !entries.length || entries.some((entry) =>
    !entry?.space?.machine_id || typeof entry.proof !== "string" || !Number.isSafeInteger(entry.omitted) ||
    entry.omitted < 0 || typeof entry.name !== "string" || !Array.isArray(entry.space.sessions) ||
    !Array.isArray(entry.space.presets) || !Array.isArray(entry.space.projects) || !Number.isSafeInteger(entry.start) ||
    !Number.isSafeInteger(entry.bytes) || entry.bytes <= 0 || entry.bytes > 8 * 2 ** 30)) throw new Error(t.backup.damaged);
  return {
    entries,
    async restore(entry: Entry, machine_id: string, indexOnly: boolean, report: Report, replaces?: string, root = "") {
      const { name, bytes, digest, start, space } = entry;
      if (!indexOnly && !root) throw new Error(t.backup.location);
      // Refuse collisions before committing anything to the destination.
      const current = portableSpaces();
      const vacant = emptyMachines().some((machine) => machine.id === machine_id);
      const rows = (s: SpaceIndex) => [...s.projects, ...s.presets, ...s.sessions];
      if (replaces !== undefined) {
        const old = current.find((one) => one.space.machine_id === replaces)?.space;
        if (!old || replaces !== space.machine_id || !revokedMachines().some((m) => m.id === replaces)) {
          throw new Error(t.backup.conflict);
        }
        const keys = (items: { id: string }[]) => items.map((item) => item.id).sort().join(",");
        for (const kind of ["projects", "presets", "sessions"] as const) {
          if (keys(old[kind]) !== keys(kind === "presets" ? restoredPresets(space) : space[kind])) throw new Error(t.backup.stale);
        }
      }
      const existing = new Set(current.filter(({ space }) => space.machine_id !== replaces)
        .flatMap((one) => rows(one.space).map(({ id }) => id)));
      if (!vacant || rows(space).some(({ id }) => existing.has(id))) {
        throw new Error(t.backup.conflict);
      }
      const { send, target, query } = machine(machine_id, space);
      const hash = sha256.create();
      report(name, 0);
      const raw = JSON.stringify(space);
      const job = indexOnly ? null : await send({ step: "receive", space: raw, path: root, bytes, digest }, "receiving");
      let uncertain = false;
      try {
        if (job) {
          if (!job.space || job.space.machine_id !== machine_id) throw new Error(t.backup.invalidIndex);
          checkIndexSize(job.space);
          await restoreSpace(job.space, null, replaces).catch(() => { throw new Error(t.backup.invalidIndex); });
        }
        for (let offset = 0; offset < bytes; offset += chunkSize) {
          const block = await archive.chunk(start, offset, bytes);
          hash.update(block);
          if (job) await writeBlock(target, block, offset, job.id, query);
          report(name, (offset + block.length) / bytes);
        }
        if (toBase64(hash.digest()) !== digest) throw new Error(t.backup.damaged);
        if (job) await send({ step: "finish", id: job.id }, "transferred").catch((error) => {
          if (error instanceof DaemonError) throw error;
          uncertain = true;
        });
      } finally {
        if (job) void send({ step: "cancel", id: job.id }, "transferred").catch(() => {});
      }
      const installed = await send({
        step: "check_archive", digest, space: raw, root: root || null,
        proof: indexOnly && !root ? entry.proof : null, replaces: replaces ?? null,
      }, "archive_status").catch((error) => {
        if (!(error instanceof DaemonError) || uncertain || error.message.includes("restore in progress")) {
          throw new CheckInstallation(t.backup.retryReceipt);
        }
        if (error.message.includes("for a preset is missing") || error.message.includes("provider is missing")) throw new Error(t.backup.profileMissing);
        throw new Error(t.backup.wrongMachine);
      });
      try {
        await restoreSpace(installed.space, installed.receipt, replaces, indexOnly && !root);
      } catch {
        throw new CheckInstallation(t.backup.indexFailed);
      }
    },
  };
}
