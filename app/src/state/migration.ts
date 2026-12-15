// Project files and conversation records are separately hashed. Only the
// destination sees both streams. The hub receives just the new index.
import type { HistoryLink, ProjectInput, Reply, Session, SpaceIndex, Transfer } from "../proto";
import { t } from "../strings";
import { open, seal } from "../lib/credentials";
import { hub, importProject, projectAt, saveProject, targetOfMachine, transferBots } from "./hub";
import { profileKey } from "./pairing";
import { ask, type Target } from "./sessions";

type Snapshot = Extract<Reply, { kind: "project_snapshot" }>;
type Part = { released?: boolean; snapshot: Snapshot; history: boolean; receiver?: string; offset: number };
const id = () => crypto.randomUUID().replaceAll("-", "");

function historyIndex(project: ProjectInput, sessions: Session[], bots: Map<string, string>) {
  const project_id = id();
  const ids = new Map(sessions.map((s) => [s.id, id()]));
  const links: HistoryLink[] = [];
  const space: SpaceIndex = {
    machine_id: project.machine_id, bots: [], order: [], trash: {},
    projects: [{ ...project, id: project_id, created_at: Math.floor(Date.now() / 1000) }],
    sessions: sessions.map((s) => {
      const source = hub.bots.find((b) => b.id === s.bot_id);
      const bot = hub.bots.find((b) => b.id === bots.get(s.bot_id));
      if (!source || !bot || bot.cli !== source.cli || bot.machine_id !== project.machine_id) {
        throw new Error(t.project.missingBot);
      }
      if (s.state === "running" || s.state === "needs_input") throw new Error(t.project.active);
      const target = ids.get(s.id)!;
      links.push({ source: s.id, target, bot_id: bot.id, cli: bot.cli });
      return { ...s, id: target, project_id, bot_id: bot.id, model: bot.model, cwd: project.cwd, worktree: null,
        title: s.named ? s.title : "", forked_from: ids.get(s.forked_from ?? "") ?? null,
        needs_access: true, state: "idle", unread: false };
    }),
  };
  return { links, space };
}

// Persist the mapping before the destination can commit. The receipt on
// that machine covers both streams, the location and every new session ID.
type Journal = ReturnType<typeof historyIndex> & { files: string; history: string };
const storage = profileKey("weft.transfers");

function transfers(): Record<string, string> {
  return JSON.parse(localStorage.getItem(storage) ?? "{}");
}

export function forgetTransfer(entry: Journal) {
  const records = transfers();
  delete records[entry.space.projects[0].id];
  if (Object.keys(records).length) localStorage.setItem(storage, JSON.stringify(records));
  else localStorage.removeItem(storage);
}

async function rememberTransfer(entry: Journal) {
  const key = entry.space.projects[0].id;
  const cipher = await seal(storage + key, JSON.stringify(entry));
  localStorage.setItem(storage, JSON.stringify({ ...transfers(), [key]: cipher }));
}

export async function pendingTransfers(): Promise<Journal[]> {
  const result = [];
  for (const [key, cipher] of Object.entries(transfers())) {
    const entry: Journal = JSON.parse(await open(storage + key, cipher));
    const { machine_id, cwd } = entry.space.projects[0];
    if (projectAt(machine_id, cwd)?.id === key) forgetTransfer(entry);
    else result.push(entry);
  }
  return result;
}

export async function recoverTransfer(entry: Journal) {
  const { space, links, files, history } = entry;
  const target = targetOfMachine(space.machine_id);
  if (!target) throw new Error(t.link.machineOffline);
  await ask(target, { kind: "project_history", sessions: links,
    action: { step: "check_project", path: space.projects[0].cwd, files, history } }, "transferred");
  await importProject(space);
  forgetTransfer(entry);
}

export function migration(from: Target, to: Target, project: ProjectInput, sessions: Session[], bots: Map<string, string>) {
  const index = sessions.length ? historyIndex(project, sessions, bots) : null;
  const group = index?.space.projects[0].id;
  let journal: Journal | undefined;
  let closed = false;
  let finishing = false;
  let registered = false;
  const parts: Part[] = [];
  async function send<K extends Reply["kind"]>(target: Target, history: boolean, action: Transfer, kind: K) {
    const current = targetOfMachine(target.machineId);
    if (!current) throw new Error(t.link.machineOffline);
    return ask(current, history ? { kind: "project_history", action,
      sessions: action.step === "prepare" || action.step === "finish" ? index!.links : [] }
      : { kind: "project_transfer", action }, kind);
  }
  const cancel = (target: Target, history: boolean, id: string) => {
    void send(target, history, { step: "cancel", id }, "transferred").catch(() => {});
  };
  const release = () => {
    for (const part of parts) {
      if (!part.released) cancel(from, part.history, part.snapshot.id);
      if (part.receiver) cancel(to, part.history, part.receiver);
    }
  };
  return {
    close() { closed = true; if (!finishing) release(); },
    async prepare(path: string) {
      for (const history of index ? [false, true] : [false]) {
        const expected = history ? sessions.map((s): [string, string, string] => [s.id, s.bot_id, s.cwd]) : undefined;
        const snapshot = await send(from, history, {
          step: "prepare", path, group, expected, bots: transferBots(from.machineId),
        }, "project_snapshot");
        if (closed) { cancel(from, history, snapshot.id); return; }
        parts.push({ snapshot, history, offset: 0 });
      }
      const [files, conversations] = parts;
      return { ...files.snapshot, bytes: files.snapshot.bytes + (conversations?.snapshot.bytes ?? 0),
        sessions: sessions.length, missing: conversations?.snapshot.skipped ?? 0 };
    },
    async copy(progress: (bytes: number) => void, checking: () => void) {
      if (journal) {
        await recoverTransfer(journal);
        journal = undefined;
        registered = true;
        return true;
      }
      let completed = 0;
      for (const part of parts) {
        const { snapshot: { bytes, digest, id }, history } = part;
        if (!part.receiver) {
          const incoming = await send(to, history, { step: "receive", path: project.cwd, bytes, digest, group }, "receiving");
          if (closed) return cancel(to, history, incoming.id);
          part.receiver = incoming.id;
        }
        const read = (offset: number) => offset < bytes
          ? send(from, history, { step: "read", id, offset }, "project_chunk") : null;
        let chunk = await read(part.offset);
        while (chunk && !closed) {
          const { data } = chunk;
          const offset = part.offset;
          const next = offset + data.length / 4 * 3 - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
          if (next <= offset || next > bytes) throw new Error(t.project.changed);
          const [, following] = await Promise.all([
            send(to, history, { step: "write", id: part.receiver, offset, data }, "transferred"), read(next),
          ]);
          part.offset = next;
          progress(completed + next);
          chunk = following;
        }
        if (closed) return;
        completed += bytes;
      }
      checking();
      const [files, history] = parts;
      if (projectAt(project.machine_id, project.cwd)) throw new Error(t.project.duplicate);
      if (index) {
        const next = { ...index, files: files.snapshot.digest, history: history.snapshot.digest };
        await rememberTransfer(next);
        if (closed) { forgetTransfer(next); return; }
        journal = next;
        // No read will be needed after this point. A client can disappear
        // during finish, leaving two of the source daemon's three slots held.
        for (const part of parts) {
          cancel(from, part.history, part.snapshot.id);
          part.released = true;
        }
      }
      finishing = true;
      try {
        await send(to, !!history, { step: "finish", id: (history ?? files).receiver!,
          project: history ? files.receiver : undefined }, "transferred");
      } catch (error) {
        // A disconnected client cannot distinguish a failed commit from a
        // lost receipt. Keep the journal for a verified registration retry.
        if (journal) {
          release();
          throw error;
        }
        for (const part of parts) {
          if (part.receiver) cancel(to, part.history, part.receiver);
          part.receiver = undefined;
          part.offset = 0;
        }
        progress(0);
        throw error;
      } finally {
        finishing = false;
      }
      release();
      parts.length = 0;
      return true;
    },
    async register() {
      if (registered) return;
      if (!index) return saveProject(project);
      await importProject(index.space);
      if (journal) forgetTransfer(journal);
    },
  };
}
