// One verified archive carries the project, conversations and referenced uploads.
// Only the new index goes to the Hub.
import { sha256 } from "@noble/hashes/sha2.js";
import type { HistoryLink, ProjectInput, Reply, Session, SpaceIndex, Transfer } from "../proto";
import { t } from "../strings";
import { fromBase64, hex, utf8 } from "../lib/bytes";
import { open, seal } from "../lib/credentials";
import { executing, hub, importProject, projectAt, sessionOf, targetOfMachine, transferPresets } from "./hub";
import { receiptStore as storage } from "./pairing";
import { ask, DaemonError, type Target, writeBlock } from "./sessions";

type Snapshot = Extract<Reply, { kind: "project_snapshot" }>;
const indexHash = (space: SpaceIndex) => hex(sha256(utf8.encode(JSON.stringify(space))));
const id = () => crypto.randomUUID().replaceAll("-", "");

function historyIndex(project: ProjectInput, sessions: Session[], presets: Map<string, string>) {
  const project_id = project.id ?? id();
  const thread_only = project.id ? true : undefined;
  if (thread_only && sessions.length !== 1) throw new Error(t.project.targetChanged);
  const ids = new Map(sessions.map((s) => [s.id, id()]));
  const links: HistoryLink[] = [];
  const space: SpaceIndex = {
    machine_id: project.machine_id, thread_only, presets: [], order: [],
    projects: [{ machine_id: project.machine_id, name: project.name, cwd: project.cwd,
      general: false, id: project_id, created_at: Math.floor(Date.now() / 1000) }],
    sessions: sessions.map((s) => {
      const source = hub.presets.find((b) => b.id === s.preset_id);
      const preset = hub.presets.find((b) => b.id === presets.get(s.preset_id));
      if (!source || !preset || preset.cli !== source.cli || preset.machine_id !== project.machine_id) {
        throw new Error(t.project.missingPreset);
      }
      if (executing(s)) throw new Error(t.project.active);
      const target = ids.get(s.id)!;
      const worktree = thread_only ? null : s.worktree;
      links.push({ source: s.id, target, thread_only, project_id, run_id: s.run_id, worktree,
        preset_id: preset.id, cli: preset.cli });
      const model = s.provider_id ? null : s.model;
      return { ...s, id: target, provider_id: undefined, model, project_id, worktree, preset_id: preset.id,
        // Only the destination CLI can confirm its model's supported levels.
        cwd: project.cwd, effort: source.cli === "agy" ? null : s.effort,
        title: s.named ? s.title : "", forked_from: ids.get(s.forked_from ?? "") ?? null,
        needs_access: true, notice: undefined, notice_seq: undefined, question_seq: undefined,
        unread: false, unread_mark: undefined };
    }),
  };
  return { links, space };
}

// Remember the mapping before the destination can commit. A lost reply
// can then be recovered without re-uploading or claiming an unrelated tree.
type Journal = ReturnType<typeof historyIndex> & { source: string; digest: string; receiver: string };

function transfers(): Record<string, string> {
  return JSON.parse(localStorage.getItem(storage) ?? "{}");
}

type Receipt = Journal | { unreadable: string; location?: string };

// A destination can hold several independent copies awaiting confirmation.
const journalKey = ({ space }: Journal) => space.thread_only ? space.sessions[0].id : space.projects[0].id;

export function forgetTransfer(entry: Receipt) {
  const records = transfers();
  delete records["unreadable" in entry ? entry.unreadable : journalKey(entry)];
  if (Object.keys(records).length) localStorage.setItem(storage, JSON.stringify(records));
  else localStorage.removeItem(storage);
}

async function rememberTransfer(entry: Journal) {
  const key = journalKey(entry);
  const cipher = await seal(storage + key, JSON.stringify(entry));
  localStorage.setItem(storage, JSON.stringify({ ...transfers(), [key]: cipher }));
}

export async function pendingTransfers(): Promise<Receipt[]> {
  const result: Receipt[] = [];
  for (const [key, cipher] of Object.entries(transfers())) {
    try {
      const entry: Journal = JSON.parse(await open(storage + key, cipher));
      const { machine_id, cwd, id } = entry.space.projects[0];
      if (journalKey(entry) !== key || typeof cwd !== "string") throw new Error("invalid project receipt");
      // The receiver expands ~/ and resolves the parent of a new directory.
      // Use the assigned IDs when a Hub acknowledgement was lost.
      const [thread] = entry.space.sessions;
      const registered = entry.space.sessions.length === 1
        ? sessionOf(thread.id)?.project_id === id &&
          hub.projects.some((p) => p.machine_id === machine_id && p.id === id)
        : projectAt(machine_id, cwd)?.id === key;
      if (registered) {
        forgetTransfer(entry);
      }
      else if (!entry.source || !entry.digest || !entry.receiver) {
        // An incomplete receipt can identify a destination for inspection,
        // but must never authorize registration or disappear during logout.
        result.push({ unreadable: key, location: cwd });
      }
      else result.push(entry);
    } catch {
      result.push({ unreadable: key });
    }
  }
  return result;
}

export class TransferAbsent extends Error {}

export async function recoverTransfer(entry: Journal, presets?: Record<string, string>) {
  const { space, links, digest, source, receiver } = entry;
  const target = targetOfMachine(space.machine_id);
  if (!target) throw new Error(t.link.machineOffline);
  const { receipt, space: replaced } = await ask(target, {
    kind: "project_transfer", peer: source, sessions: links, index: indexHash(space),
    action: { step: "check_project", id: receiver, space: JSON.stringify(space), digest, presets } }, "project_status");
  if (receipt === null && !replaced) {
    forgetTransfer(entry);
    throw new TransferAbsent(t.project.notInstalled);
  }
  if (!receipt) throw new Error(t.project.incompleteReceipt);
  if (links.length === 1) {
    const [link] = links;
    const project = replaced?.projects[0];
    const thread = replaced?.sessions[0];
    if (!replaced || replaced.machine_id !== space.machine_id || replaced.thread_only !== space.thread_only ||
        replaced.projects.length !== 1 || project?.id !== link.project_id || project.machine_id !== space.machine_id ||
        replaced.sessions.length !== 1 || thread?.id !== link.target || thread.project_id !== project.id ||
        thread.run_id !== link.run_id || thread.worktree !== link.worktree ||
        thread.preset_id !== (presets?.[link.preset_id] ?? link.preset_id) ||
        (space.thread_only && (project.cwd !== space.projects[0].cwd || thread.cwd !== project.cwd))) {
      throw new Error(t.project.targetChanged);
    }
  }
  await importProject(replaced ?? space, entry.source, receipt);
  forgetTransfer(entry);
  return replaced ?? space;
}

export function projectTransfer(
  from: Target, to: Target, input: ProjectInput, sessions: Session[], presets: Map<string, string>, copyId?: string,
) {
  const index = historyIndex(input, sessions, presets);
  const [project] = index.space.projects;
  const copying = !!index.space.thread_only || !!copyId;
  if (from.machineId === to.machineId || project.machine_id !== to.machineId ||
      (copying && (sessions.length !== 1 || (copyId && sessions[0].id !== copyId)))) {
    throw new Error(t.project.targetChanged);
  }
  const expected = sessions.map((s): [string, string, string | null, string] =>
    [s.id, s.preset_id, s.provider_id ?? null, s.cwd]);
  const source = copying ? { ...sessions[0] } : undefined;
  if (source && (source.archived ||
      !hub.presets.some((b) => b.id === source.preset_id && b.machine_id === from.machineId))) {
    throw new Error(t.project.sourceChanged);
  }
  const preset = source && { ...hub.presets.find((b) => b.id === index.links[0].preset_id)! };
  const changed = () => {
    const existing = projectAt(project.machine_id, project.cwd);
    if (index.space.thread_only ? existing?.id !== project.id : existing) return t.project.targetChanged;
    if (source && preset) {
      const current = sessionOf(source.id);
      if (!current || current.archived || current.archive_revision !== source.archive_revision ||
          current.run_id !== source.run_id || current.project_id !== source.project_id ||
          current.preset_id !== source.preset_id || current.cwd !== source.cwd ||
          current.worktree !== source.worktree) return t.project.sourceChanged;
      if (executing(current)) return t.project.activeThread;
      const live = hub.presets.find((b) => b.id === preset.id);
      if (!live || live.machine_id !== project.machine_id || live.cli !== preset.cli || live.env_id !== preset.env_id) {
        return t.project.targetChanged;
      }
    }
    return "";
  };
  const hash = indexHash(index.space);
  let snapshot: Snapshot | undefined;
  let receiver: string | undefined;
  let journal: Journal | undefined;
  let offset = 0;
  const controller = new AbortController();
  const { signal } = controller;
  let finishing = false;
  function query(target: Target, action: Transfer) {
    const sessions = action.step === "prepare" || action.step === "finish" ||
      (action.step === "receive" && copying) ? index.links : [];
    const peer = target === from ? to.machineId : from.machineId;
    return { kind: "project_transfer", peer, action, sessions, index: hash } as const;
  }
  async function send<K extends Reply["kind"]>(target: Target, action: Transfer, kind: K) {
    const current = targetOfMachine(target.machineId);
    if (!current) throw new Error(t.link.machineOffline);
    const cancellable = action.step !== "cancel" && action.step !== "finish";
    return ask(current, query(target, action), kind, cancellable ? signal : undefined);
  }
  const cancel = (target: Target, id: string) => {
    void send(target, { step: "cancel", id }, "transferred").catch(() => {});
  };
  const release = () => {
    if (snapshot) cancel(from, snapshot.id);
    if (receiver) cancel(to, receiver);
    snapshot = receiver = undefined;
  };
  const receive = async ({ bytes, digest }: Snapshot) => {
    const space = copying ? JSON.stringify(index.space) : null;
    const incoming = await send(to, { step: "receive", space, path: project.cwd, bytes, digest }, "receiving");
    if (signal.aborted) return cancel(to, incoming.id);
    receiver = incoming.id;
  };
  return {
    targetId: index.space.sessions[0]?.id,
    changed,
    close() {
      controller.abort();
      if (!finishing) release();
    },
    async prepare(path: string) {
      await importProject(index.space, from.machineId);
      if (signal.aborted) return;
      snapshot = await send(from, {
        step: "prepare", roots: [path], expected, presets: transferPresets(from.machineId),
      }, "project_snapshot");
      if (signal.aborted) { release(); return; }
      if (copying) {
        try {
          const problem = changed();
          if (problem) throw new Error(problem);
          // Pin the destination before preview. Wait for confirmation to send the archive.
          await receive(snapshot);
        } catch (error) {
          release();
          throw error;
        }
        if (signal.aborted) return;
      }
      return { ...snapshot, sessions: sessions.length, skipped: snapshot.omitted, missing: snapshot.skipped };
    },
    async copy(progress: (bytes: number) => void, checking: () => void) {
      if (journal) return true;
      if (!snapshot) throw new Error(t.project.expired);
      const problem = changed();
      if (problem) throw new Error(problem);
      const { bytes, digest, id } = snapshot;
      if (!receiver && !copying) await receive(snapshot);
      if (signal.aborted) return;
      if (!receiver) throw new Error(t.project.expired);
      const read = (at: number) => at < bytes
        ? send(from, { step: "read", id, offset: at }, "project_chunk") : null;
      let chunk = await read(offset);
      while (chunk && !signal.aborted) {
        const block = fromBase64(chunk.data);
        const next = offset + block.length;
        if (next <= offset || next > bytes) throw new Error(t.project.changed);
        const target = targetOfMachine(to.machineId);
        if (!target) throw new Error(t.link.machineOffline);
        const [, following] = await Promise.all([
          writeBlock(target, block, offset, receiver, (action) => query(to, action), signal),
          read(next),
        ]);
        if (signal.aborted) return;
        offset = next;
        progress(next);
        chunk = following;
      }
      if (signal.aborted) return;
      const entry = { ...index, source: from.machineId, digest, receiver };
      await rememberTransfer(entry);
      const invalid = changed();
      if (signal.aborted || invalid) {
        forgetTransfer(entry);
        if (signal.aborted) return;
        throw new Error(invalid);
      }
      journal = entry;
      checking();
      finishing = true;
      try {
        await send(to, { step: "finish", id: receiver }, "transferred");
      } catch (error) {
        // A delivered rejection means installation failed. On timeout or
        // disconnect, keep the signed-in client's receipt for verification.
        if (error instanceof DaemonError) {
          cancel(to, entry.receiver);
          forgetTransfer(entry);
          journal = undefined;
          receiver = undefined;
          offset = 0;
          progress(0);
        }
        throw error;
      } finally {
        finishing = false;
        if (signal.aborted || journal) release();
      }
      return true;
    },
    async register() {
      if (!journal) throw new Error(t.project.expired);
      return recoverTransfer(journal);
    },
  };
}
