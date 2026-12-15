import { sha256 } from "@noble/hashes/sha2.js";

import { chunkSize, reader, type Source, writer } from "../lib/archives";
import { fromBase64, toBase64 } from "../lib/bytes";
import type { Reply, SpaceIndex, Transfer } from "../proto";
import { t } from "../strings";
import { hub, portableSpaces, restoreSpace, targetOfMachine, transferBots } from "./hub";
import { ask, draftsSynced } from "./sessions";

interface Entry {
  name: string;
  space: SpaceIndex;
  start: number;
  bytes: number;
  digest: string;
  skipped: number;
  omitted: number;
}
type Report = (name: string, fraction: number) => void;

function rootsOf(space: SpaceIndex) {
  return [...new Set([...space.projects, ...space.sessions].map((item) => item.cwd))];
}

function machine(id: string) {
  const target = targetOfMachine(id);
  if (!target || !hub.machines.find((m) => m.id === id)?.online) throw new Error(t.link.machineOffline);
  return <K extends Reply["kind"]>(action: Transfer, expected: K) => ask(target, { kind: "archive", action }, expected);
}

export const revokedMachines = () => hub.pairing?.privateKey ? hub.machines.filter((m) => !m.endpoint) : [];

function availableSpaces() {
  const excluded = new Set(revokedMachines().map((m) => m.id));
  return portableSpaces().filter(({ space }) => !excluded.has(space.machine_id));
}

export async function backup(report: Report) {
  const spaces = availableSpaces();
  if (!spaces.length || !draftsSynced() || spaces.some(({ space }) =>
    space.sessions.some((s) => s.state === "running" || s.state === "needs_input"))) {
    throw new Error(t.backup.busy);
  }
  const index: Entry[] = [];
  const output = await writer();
  try {
    for (const { name, space } of spaces) {
      report(name, 0);
      const send = machine(space.machine_id);
      const roots = rootsOf(space);
      const expected = space.sessions.map((s): [string, string, string] => [s.id, s.bot_id, s.cwd]);
      const { id, bytes, digest, skipped, omitted } = await send({
        step: "prepare", path: "", roots, expected, bots: transferBots(space.machine_id),
      }, "project_snapshot");
      try {
        if (omitted === undefined) throw new Error(t.backup.upgrade);
        index.push({ name, space, bytes, digest, start: output.position(), skipped, omitted });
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

export async function inspect(file: Source, recovery = "") {
  const archive = await reader(file, recovery);
  const entries = archive.index as Entry[];
  if (!Array.isArray(entries) || !entries.length || entries.some((entry) =>
    !entry?.space?.machine_id || !Number.isSafeInteger(entry.omitted) || entry.omitted < 0 || typeof entry.name !== "string" || !Array.isArray(entry.space.sessions) ||
    !Array.isArray(entry.space.bots) || !Array.isArray(entry.space.projects) || !Number.isSafeInteger(entry.start) ||
    !Number.isSafeInteger(entry.bytes) || entry.bytes <= 0 || entry.bytes > 8 * 2 ** 30)) throw new Error(t.backup.damaged);
  return {
    entries,
    async restore(entry: Entry, machine_id: string, indexOnly: boolean, report: Report, replaces?: string, root = "") {
      const { name, bytes, digest, start, space } = entry;
      if (!indexOnly && !root) throw new Error(t.backup.location);
      const roots = rootsOf(space);
      const location = (cwd: string) => root ? root + (root.includes("\\") ? "\\" : "/") +
        "project-" + (roots.indexOf(cwd) + 1) : cwd;
      // Refuse collisions before committing anything to the destination.
      const current = portableSpaces();
      const destination = current.find((one) => one.space.machine_id === machine_id)?.space;
      const rows = (s: SpaceIndex) => [...s.projects, ...s.bots, ...s.sessions];
      if (replaces !== undefined) {
        const old = current.find((one) => one.space.machine_id === replaces)?.space;
        if (!old || replaces !== space.machine_id || !revokedMachines().some((m) => m.id === replaces)) {
          throw new Error(t.backup.conflict);
        }
        const keys = (items: { id: string }[]) => items.map((item) => item.id).sort().join(",");
        for (const kind of ["projects", "bots", "sessions"] as const) {
          if (keys(old[kind]) !== keys(space[kind])) throw new Error(t.backup.stale);
        }
      }
      const existing = new Set(current.filter(({ space }) => space.machine_id !== replaces)
        .flatMap((one) => rows(one.space).map(({ id }) => id)));
      if (hub.machines.find((m) => m.id === machine_id)?.endpoint?.dedicated && space.bots.length > 1) {
        throw new Error(t.join.dedicatedHint);
      }
      if (!destination || rows(destination).length || rows(space).some(({ id }) => existing.has(id))) {
        throw new Error(t.backup.conflict);
      }
      const send = machine(machine_id);
      const hash = sha256.create();
      report(name, 0);
      if (indexOnly) {
        await send({ step: "check_archive", digest, path: root || undefined }, "transferred").catch(() => {
          throw new Error(t.backup.wrongMachine);
        });
      }
      const job = indexOnly ? null : await send({ step: "receive", path: root, bytes, digest }, "receiving");
      try {
        for (let offset = 0; offset < bytes; offset += chunkSize) {
          const block = await archive.chunk(start, offset, bytes);
          hash.update(block);
          if (job) await send({ step: "write", id: job.id, offset, data: toBase64(block) }, "transferred");
          report(name, (offset + block.length) / bytes);
        }
        if (toBase64(hash.digest()) !== digest) throw new Error(t.backup.damaged);
        if (job) await send({ step: "finish", id: job.id }, "transferred");
      } finally {
        if (job) void send({ step: "cancel", id: job.id }, "transferred").catch(() => {});
      }
      try {
        await restoreSpace({ ...space, machine_id, projects: space.projects.map((p) => ({ ...p, machine_id, cwd: location(p.cwd) })),
          sessions: root ? space.sessions.map((s) => ({ ...s, cwd: location(s.cwd), worktree: null, needs_access: true })) : space.sessions,
          bots: space.bots.map((b) => ({ ...b, machine_id })) }, replaces);
      } catch {
        throw new Error(t.backup.indexFailed);
      }
    },
  };
}
