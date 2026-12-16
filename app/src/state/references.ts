import { markdownLanguage } from "@codemirror/lang-markdown";
import { createEffect, createMemo, createSignal, untrack } from "solid-js";

import { byId } from "../lib/list";
import { projectName } from "../lib/names";
import type { IconName } from "../lib/icons";
import type { Session } from "../proto";
import { t } from "../strings";
import { hub, sessionOf, targetOfMachine, threadRevision } from "./hub";
import type { CrossReference } from "./outbox";
import { noteIndex } from "./notes";
import { ask, content, previewMessages } from "./sessions";
import { openNote } from "./thread";
import { seek, select } from "./ui";

export interface Reference {
  marker: string;
  at: number;
  thread: string;
  message?: string;
  version?: number;
  notify?: boolean;
}

export const reference = (id: string, message?: string) => "@{" + id + (message ? "#" + message : "") + "}";
export const noteReference = (id: string, version: number) => "@{" + id + "~" + version + "}";

export function references(text: string): Reference[] {
  if (!text.includes("@{")) return [];
  const tree = markdownLanguage.parser.parse(text);
  const refs: Reference[] = [];
  for (const match of text.matchAll(/@\{([0-9a-f]{32})(?:#([^{}\s]{1,512})|~([1-9][0-9]{0,3})|(!))?\}/g)) {
    const [marker, thread, message, number, notify] = match;
    const at = match.index;
    if (text[at - 1] === "\\" || Number(number) > 8192) continue;
    const node = tree.resolveInner(at, 1);
    let hidden = false;
    for (let here: typeof node | null = node; here; here = here.parent) {
      if (/^(InlineCode|FencedCode|CodeBlock|Blockquote|Link|Image|HTMLBlock|HTMLTag)$/.test(here.name)) {
        hidden = true;
        break;
      }
    }
    if (hidden) continue;
    refs.push({ marker, at, thread, message, notify: !!notify, version: number ? Number(number) : undefined });
  }
  return refs;
}

// A link from an isolated workspace may point out. Other machines cannot
// browse it as a target. Same-machine references never need a relay grant.
function machine(id: string) {
  return byId(hub.machines, byId(hub.presets, sessionOf(id)?.preset_id)?.machine_id);
}

export function linkedThread(id: string, thread: string) {
  const session = sessionOf(thread);
  if (!session || session.needs_access && !session.archived) return;
  const from = machine(id);
  const to = machine(thread);
  if (from && to?.endpoint && (from.id === to.id || !to.endpoint.isolated)) return session;
}

export function mentionable(id: string, thread: string) {
  const session = linkedThread(id, thread);
  return session?.archived ? undefined : session;
}

export function address(thread: Session) {
  const project = byId(hub.projects, thread.project_id);
  return [machine(thread.id)?.name, project && projectName(project), thread.title || t.side.untitled]
    .filter(Boolean).join(" / ");
}

// Freeze the user's selections before confirming. Retries cannot acquire
// a different thread, a new run, or a new scope after a restore.
export function crossReferences(owner: Session, refs: Reference[]): CrossReference[] | string {
  if (new Set(refs.map((ref) => ref.marker)).size > 128) return t.thread.tooManyReferences;
  const unique = new Map<string, CrossReference>();
  const from = machine(owner.id);
  for (const ref of refs) {
    const thread = linkedThread(owner.id, ref.thread);
    if (thread?.archived) return t.side.archivedReference;
    const to = machine(ref.thread);
    if (!thread || !from || !to) return t.thread.referenceChanged;
    if (from.id === to.id) continue;
    if (!from.online || !to.online) return t.thread.needOnline;
    const marker = ref.marker.slice(2, -1);
    unique.set(marker, { from: from.id, to: to.id, marker, source: threadRevision(owner), target: threadRevision(thread) });
  }
  return [...unique.values()];
}

export function label(id: string, ref: Reference) {
  const session = linkedThread(id, ref.thread);
  if (!session) return t.thread.missing;
  const to = machine(ref.thread);
  const remote = to && to.id !== machine(id)?.id ? to.name + " / " : "";
  const location = ref.notify && !session.archived ? t.thread.allowNotify :
    ref.version ? t.thread.note + " v" + ref.version : ref.message ? t.thread.message : "";
  return "@" + remote + (session.title || t.side.untitled) + (location ? " · " + location : "");
}

export function visit(id: string, ref: Reference) {
  if (!linkedThread(id, ref.thread)) return;
  if (ref.message) seek(ref.thread, ref.message);
  else {
    select(ref.thread);
    if (ref.version) openNote(ref.thread, ref.version);
  }
}

type Option = { value: string; label: string; note?: string; icon: IconName };
type Row = { id: string; name: string; project: string; machine: string; location: string; recent: number };
const route = (...ids: string[]) => "/" + ids.join("/");
const parts = (path: string) => path.split("/").filter(Boolean);
const clean = (text: string) => text.slice(0, 180).replace(/\s+/g, " ").trim();
const safeId = (id: string) => id && !/[{}\s]/.test(id) && id.length <= 512;

export function referenceChoices(id: string, input: () => string | undefined) {
  const [path, go] = createSignal("");
  const [hits, show] = createSignal<{ key: string; choices: Option[]; failed?: boolean }>();
  const [page, setPage] = createSignal({ key: "", size: 0 });
  const pageKey = () => path() + ":" + input();
  const open = createMemo(() => input() !== undefined);
  const notify = () => input()?.startsWith("!") ?? false;
  const word = () => input()?.slice(notify() ? 1 : 0) ?? "";
  createEffect(open, (on) => { if (!on) { go(""); show(undefined); } });

  // Snapshot titles once per opening. Typing only filters local names.
  const catalog = createMemo(() => {
    if (!open()) return;
    const owner = machine(id);
    const project = sessionOf(id)?.project_id;
    if (!owner) return;
    const machines = hub.machines.filter((m) => m.endpoint && (m.id === owner.id || !m.endpoint.isolated))
      .sort((a, b) => Number(b.id === owner.id) - Number(a.id === owner.id));
    const names = new Map(machines.map((m) => [m.id, m.name]));
    const projects = hub.projects.filter((p) => names.has(p.machine_id));
    const places = new Map(projects.map((p) => [p.id, { name: projectName(p), machine: p.machine_id }]));
    const sessions = hub.sessions;
    const rows = untrack(() => {
      const list: Row[] = [];
      for (const s of sessions) {
        const place = places.get(s.project_id);
        if (!place || s.needs_access || s.archived) continue;
        const location = names.get(place.machine) + " / " + place.name;
        list.push({ id: s.id, name: s.title || t.side.untitled, location, project: s.project_id,
          machine: place.machine, recent: s.updated_at });
      }
      return list.sort((a, b) => Number(b.project === project) - Number(a.project === project) || b.recent - a.recent);
    });
    return { owner, machines, projects, rows };
  });

  // Searching titles never broadcasts the search to every daemon. Only
  // the explicitly chosen workspace (initially this one) sees the text.
  const lookup = createMemo(() => {
    const data = catalog();
    if (!data || notify()) return;
    const [workspace, project, thread] = parts(path());
    const term = word();
    if (!thread && term.length < 2) return;
    const target = targetOfMachine(workspace || data.owner.id);
    if (!target?.online || workspace && !data.machines.some((m) => m.id === workspace)) return;
    if (thread && !mentionable(id, thread)) return;
    const revision = thread ? content.notes[target.machineId] ?? 0 : 0;
    return { target, project, thread, term, revision, key: JSON.stringify([path(), term, target.machineId, revision]) };
  });
  createEffect(lookup, (filter) => {
    if (!filter) return;
    const { target, project, thread, term, key, revision } = filter;
    const controller = new AbortController();
    const signal = controller.signal;
    const load = async () => {
      const choices: Option[] = [];
      let failed = false;
      if (thread) {
        const version = /^v\d+$/i.test(term);
        const [notes, messages] = await Promise.all([
          !term || version ? noteIndex(target, revision).catch(() => { failed = true; }) : undefined,
          version ? [] : previewMessages(target, thread, term, signal).catch(() => { failed = true; return []; }),
        ]);
        const head = notes?.find((note) => note.thread === thread);
        if (head) {
          const selected = version ? Number(term.slice(1)) : head.version;
          if (selected >= 1 && selected <= head.version) choices.push({ value: noteReference(thread, selected), icon: "note",
            label: t.thread.note + " · v" + selected, note: head.title || t.thread.pinVersion });
        }
        for (const message of messages.reverse()) {
          if (!safeId(message.id) || !message.text.trim()) continue;
          choices.push({ value: reference(thread, message.id), icon: "quote", label: clean(message.text),
            note: message.user ? t.thread.userMessage : t.thread.replyMessage });
        }
      } else {
        const { hits } = await ask(target, { kind: "search", text: term }, "messages", signal);
        for (const hit of hits) {
          const session = mentionable(id, hit.session_id);
          if (!session || project && project !== session.project_id || !hit.item_id || !safeId(hit.item_id)) continue;
          choices.push({ value: reference(session.id, hit.item_id), icon: "quote",
            label: t.thread.message + " · " + (session.title || t.side.untitled), note: clean(hit.excerpt) });
          if (choices.length === 6) break;
        }
      }
      if (!signal.aborted && target.valid?.()) show({ key, choices, failed });
    };
    const timer = setTimeout(() => void load().catch(() => {
      if (!signal.aborted) show({ key, choices: [], failed: true });
    }), term ? 220 : 0);
    return () => { clearTimeout(timer); controller.abort(); };
  });

  const place = () => {
    const [workspace, project, thread] = parts(path());
    const data = catalog();
    if (!data) return;
    const name = byId(data.machines, workspace)?.name;
    const folder = byId(data.projects, project);
    return [name, folder && projectName(folder), thread && (sessionOf(thread)?.title || t.side.untitled)]
      .filter(Boolean).join(" / ");
  };
  const results = () => hits()?.key === lookup()?.key ? hits() : undefined;
  const options = createMemo((): Option[] => {
    const data = catalog();
    if (!data) return [];
    const [workspace, project, thread] = parts(path());
    const term = word().toLowerCase();
    const send = notify();
    const choices: Option[] = [];
    const pick = (row: Row): Option => ({
      value: send ? "@{" + row.id + "!}" : route(row.machine, row.project, row.id),
      icon: send ? "shuttle" : "conversation", label: row.name,
      note: project ? (send ? t.thread.notifyHint : t.thread.selectScope) : row.location,
    });
    const matches = (item: Row) => (!workspace || item.machine === workspace) && (!project || item.project === project)
      && (!send || item.id !== id) && (!term || (item.name + " " + item.location).toLowerCase().includes(term));
    if (thread) {
      // Never offer a broader scope as a fallback for a pending, missing
      // or mistyped passage. Enter may only accept a matching result.
      if (!term && mentionable(id, thread)) {
        if (!send) choices.push({ value: reference(thread), icon: "conversation",
          label: t.thread.wholeThread, note: t.thread.liveReference });
        if (thread !== id) choices.push({ value: "@{" + thread + "!}", icon: "shuttle",
          label: t.thread.allowNotify, note: t.thread.notifyHint });
      }
      return choices.concat(results()?.choices ?? []);
    }
    const rows = data.rows.filter(matches);
    if (term || project) {
      const size = page().key === pageKey() ? page().size : 0;
      const end = size + (term ? 18 : 40);
      for (const row of rows.slice(0, end)) choices.push(pick(row));
      if (rows.length > end) choices.push({ value: "/more", icon: "down",
        label: t.thread.moreThreads, note: end + " / " + rows.length });
    } else if (!workspace) {
      for (const row of rows.slice(0, 3)) choices.push(pick(row));
      if (!send) choices.push({
        value: "@!", icon: "shuttle", label: t.thread.notify, note: t.thread.notifyHint,
      });
      const used = new Set(rows.map((s) => s.machine));
      for (const m of data.machines) if (used.has(m.id)) choices.push({
        value: route(m.id), icon: "machine", label: m.name, note: m.online ? t.thread.browseProjects : t.side.offline,
      });
    } else {
      const used = new Set(rows.map((s) => s.project));
      for (const p of data.projects) if (used.has(p.id)) choices.push({
        value: route(workspace, p.id), icon: "project", label: projectName(p), note: t.thread.browseThreads,
      });
    }
    return choices.concat(results()?.choices ?? []);
  });
  const back = () => {
    if (!path()) return false;
    go(path().slice(0, path().lastIndexOf("/")));
    return true;
  };
  const more = () => {
    const size = options().findIndex((option) => option.value === "/more");
    if (size >= 0) setPage({ key: pageKey(), size });
    return size;
  };
  const empty = () => {
    if (!open() || options().length) return;
    if (lookup() && !results()) return t.local.loading;
    const to = parts(path())[0];
    if (to && !targetOfMachine(to)?.online) return t.local.offline;
    if (results()?.failed) return t.thread.readFailed;
    return t.local.noMatch;
  };
  return { options, enter: go, back, place, more, empty, caption: () => notify() ? t.thread.notify :
    parts(path()).length === 3 ? t.thread.pickPassage : t.thread.browse };
}
