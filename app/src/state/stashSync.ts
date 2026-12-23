// Pending snapshots survive a restart. Only the owning machine can
// receive them. All accepted saves and removals use the same immutable key.
import { createEffect, onCleanup } from "solid-js";
import { createLoad } from "../lib/load";
import { pendingStashThreads } from "../lib/cache";
import type { Attachment } from "../proto";
import { hub, sessionOf, targetOf } from "./hub";
import { connectMachine, content, draftMachine, editStash, markComposer, messageFits, query, upload } from "./sessions";
import { deleteStash, keepOnDevice, listStashes, restoreStash, type Stash } from "./stashes";

const sending = new Map<string, Promise<void>>();
const stashKey = (row: Stash) => row.key.slice(row.key.lastIndexOf(":") + 1).replaceAll("-", "");
const previews = async (id: string, signal?: AbortSignal) =>
  (await query(id, { kind: "stashes" }, "stashes", signal)).entries;
export const STASH_LIMIT = 64;

export function syncStash(id: string, row: Stash, ready?: Attachment[] | null) {
  const pending = sending.get(row.key);
  if (pending) return pending;
  const session = sessionOf(id);
  const run = session?.run_id;
  const revision = session?.archive_revision;
  const valid = () => {
    const s = sessionOf(id);
    return !!run && s?.run_id === run && s.archive_revision === revision && !s.archived && !s.needs_access &&
      targetOf(id)?.machineId === row.owner && content.daemons[row.owner] === "online";
  };
  const send = async () => {
    if (!row.sync || !run || !valid()) throw new Error("offline");
    const key = stashKey(row);
    const attachments = ready ?? [];
    if (!ready && row.parts.length) {
      // Check quota and a lost acknowledgement before transferring any bytes.
      const saved = await previews(id);
      if (!valid()) throw new Error("thread changed");
      if (saved.some((entry) => entry.key === key)) {
        markComposer(id, row.owner, { receipt: { key, saved: true } });
        return deleteStash(row);
      }
      if (saved.length >= STASH_LIMIT) throw new Error("full");
      for (const [marker, file] of await restoreStash(row, row.owner)) {
        const stored = await upload(id, file, valid, () => {});
        attachments.push({ ...stored, marker });
      }
      if (!messageFits(row.text, attachments)) return keepOnDevice(id, row);
    }
    if (!valid()) throw new Error("thread changed");
    await editStash(id, run, key, { kind: "save", text: row.text, attachments });
    await deleteStash(row);
  };
  const job = send().finally(() => sending.delete(row.key));
  sending.set(row.key, job);
  return job;
}

export async function flushStashes(id: string) {
  const owner = targetOf(id)?.machineId;
  if (!owner || content.daemons[owner] !== "online") return false;
  const rows = (await listStashes(id)).filter((row) => row.sync && row.owner === owner);
  for (const row of rows.reverse()) {
    try {
      await syncStash(id, row);
    } catch {
      if (content.daemons[owner] !== "online") break;
    }
  }
  return rows.length > 0;
}

// Follow connections, independent of which composers are mounted. Reading
// only IndexedDB keys avoids opening large conversations just to retry edits.
export function followStashes() {
  createEffect(() => hub.loaded && hub.status === "online" && hub.machines
    .filter((m) => m.online).map((m) => m.id + ":" + content.daemons[m.id]).join(","), (online) => {
    if (!online) return;
    let current = true;
    void pendingStashThreads().then(async (ids) => {
      for (const id of ids) {
        if (!current) break;
        const s = sessionOf(id);
        const target = targetOf(id);
        if (!s || s.archived || s.needs_access || !target?.online) continue;
        if (content.daemons[target.machineId] !== "online") connectMachine(target);
        else if (await flushStashes(id) && current) {
          // The composer can be closed when an offline save goes through.
          // Refresh both counts from the same deduplicated tray.
          void refreshTray(id, target.machineId).catch(() => {});
        }
      }
    }).catch(() => {}); // The tray surfaces storage errors and allows retry.
    return () => { current = false; };
  });
}

// After a change the directory owns the refresh. A composer can reuse
// the result, but leaving the thread must not cancel the badge update.
const refreshing = new Map<string, {
  owner?: string;
  result: Promise<TrayEntry[]>;
  repeat: () => void;
}>();
function refreshTray(id: string, owner: string | undefined) {
  const prior = refreshing.get(id);
  if (prior && prior.owner === owner) {
    prior.repeat();
    return prior.result;
  }
  // Saves can finish while a preview read is pending. Existing subscribers
  // follow the last read in the burst, even after their composer closes.
  let again = false;
  const collect = async () => {
    for (;;) {
      again = false;
      try {
        const entries = await readTray(id, owner, () => !again);
        if (!again) return entries;
      } catch (error) {
        if (!again) throw error;
      }
    }
  };
  const result = collect().finally(() => {
    if (refreshing.get(id)?.result === result) refreshing.delete(id);
  });
  refreshing.set(id, { owner, result, repeat: () => { again = true; } });
  return result;
}

export function createTray(id: string) {
  let mounted = true;
  onCleanup(() => { mounted = false; });
  const rows = createLoad((_, signal) => {
    const job = refreshing.get(id);
    const owner = draftMachine(id);
    return job && job.owner === owner ? job.result : readTray(id, owner, () => !signal.aborted, signal);
  });
  const refresh = (owner: string | undefined) => {
    // An owner change may make this a background-only read.
    void refreshTray(id, owner).catch(() => {});
    if (mounted) rows.reload();
  };
  return { ...rows, refresh };
}

async function readTray(id: string, owner: string | undefined, current: () => boolean, signal?: AbortSignal) {
  const pending = (await listStashes(id)).filter((row) => row.owner === owner);
  const valid = () => current() && owner === (draftMachine(id) ?? targetOf(id)?.machineId);
  if (!valid()) throw new Error("machine changed");
  // A local save survives a failed preview request. Show it while the
  // remote tray is pending and keep the last successful synchronized count.
  const keys = pending.map(stashKey);
  if (owner) markComposer(id, owner, { pending: keys });
  const online = owner && targetOf(id)?.machineId === owner && content.daemons[owner] === "online";
  const remote = online ? await previews(id, signal) : [];
  if (!valid()) throw new Error("machine changed");
  const saved = new Set(remote.map((entry) => entry.key));
  if (owner && online) markComposer(id, owner, { pending: keys, synced: [...saved] });
  return [
    ...pending.filter((row) => !saved.has(stashKey(row))).map((row) => ({
      owner, key: stashKey(row), at: row.at, text: row.text.slice(0, 300), files: row.parts.length, local: row,
    })),
    ...remote.map((entry) => ({ ...entry, owner, local: undefined })),
  ];
}

export type TrayEntry = Awaited<ReturnType<typeof readTray>>[number];
