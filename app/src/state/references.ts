import { markdownLanguage } from "@codemirror/lang-markdown";
import { createMemo, createSignal, untrack } from "solid-js";

import { branchLabel, clockTime } from "../lib/format";
import { byId } from "../lib/list";
import { projectName } from "../lib/names";
import type { IconName } from "../lib/icons";
import type { Machine, Session } from "../proto";
import { t } from "../strings";
import { hub, sessionOf, threadRevision } from "./hub";
import type { CrossReference } from "./outbox";
import { content, readTail } from "./sessions";
import { select } from "./ui";

export type Reference = { marker: string; at: number } & ({ thread: string } | { machine: string });

export const reference = (id: string) => "@{" + id + "}";

export function references(text: string): Reference[] {
  if (!text.includes("@{")) return [];
  const tree = markdownLanguage.parser.parse(text);
  const refs: Reference[] = [];
  for (const match of text.matchAll(/@\{(machine:)?([0-9a-f]{32})\}/g)) {
    const [marker, peer, id] = match;
    const at = match.index;
    if (text[at - 1] === "\\") continue;
    const node = tree.resolveInner(at, 1);
    let hidden = false;
    for (let here: typeof node | null = node; here; here = here.parent) {
      if (/^(InlineCode|FencedCode|CodeBlock|Blockquote|Link|Image|HTMLBlock|HTMLTag)$/.test(here.name)) {
        hidden = true;
        break;
      }
    }
    if (hidden) continue;
    refs.push(peer ? { marker, at, machine: id } : { marker, at, thread: id });
  }
  return refs;
}

// A link from an isolated workspace may point out. Other machines cannot
// browse it as a target.
function machine(id: string) {
  return byId(hub.machines, byId(hub.presets, sessionOf(id)?.preset_id)?.machine_id);
}

// Machine markers identify peers for the CLI. Thread references have
// their own directional isolation rules and can grant collaboration.
function peer(from: Machine | undefined, to: Machine | undefined) {
  return from?.endpoint && !from.endpoint.isolated && to?.endpoint && !to.endpoint.isolated &&
    from.id !== to.id ? to : undefined;
}

function machineLabel(target: Machine) {
  const duplicate = hub.machines.some((m) => m.id !== target.id && m.name === target.name);
  return duplicate ? target.name + " · " + target.id.slice(-6) : target.name;
}

export function linkedThread(id: string, thread: string) {
  const session = sessionOf(thread);
  if (!session || session.needs_access && !session.archived) return;
  const from = machine(id);
  const to = machine(thread);
  if (from?.endpoint && to?.endpoint && (from.id === to.id || !to.endpoint.isolated)) return session;
}

export function mentionable(id: string, thread: string) {
  const session = linkedThread(id, thread);
  return session?.archived ? undefined : session;
}

// Share one index across visible mentions. Typing a prompt or receiving
// a progress update does not scan the catalog for each chip.
const titleKey = (thread: Session) => thread.project_id + ":" + (thread.title || t.side.untitled);
const qualifiers = createMemo(() => {
  const groups = new Map<string, Session[]>();
  for (const thread of hub.sessions) {
    const key = titleKey(thread);
    const rows = groups.get(key);
    if (rows) rows.push(thread);
    else groups.set(key, [thread]);
  }
  const result = new Map<string, string>();
  for (const rows of groups.values()) {
    if (rows.length === 1) continue;
    const tags = new Map<string, Session[]>();
    for (const row of rows) {
      const name = row.worktree && branchLabel(row.worktree);
      const tag = name && name.length > 16 ? "…" + Array.from(name).slice(-15).join("")
        : name || clockTime(row.created_at * 1000);
      const matches = tags.get(tag);
      if (matches) matches.push(row);
      else tags.set(tag, [row]);
    }
    for (const [tag, matches] of tags) {
      matches.sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id));
      matches.forEach((row, i) => result.set(row.id, matches.length === 1 ? tag : (i + 1) + " · " + tag));
    }
  }
  return result;
});

function caption(thread: Session, qualified = false) {
  let title = thread.title || t.side.untitled;
  if (qualified) {
    const project = byId(hub.projects, thread.project_id);
    title = [machine(thread.id)?.name, project && projectName(project), title].filter(Boolean).join(" / ");
  }
  const tag = qualifiers().get(thread.id);
  // The picker and inline chips elide on the right, especially on phones.
  return tag ? tag + " · " + title : title;
}

// Never subscribe to another thread or fetch a transcript to populate the picker.
function excerpt(id: string) {
  return readTail(id, items => {
    const rows = items.length ? items : content.views[id]?.preview;
    if (!rows) return;
    for (let i = rows.length - 1; i >= Math.max(0, rows.length - 64); i--) {
      const { parent, body } = rows[i];
      if (!parent && body.kind === "user" && body.text) {
        return body.text.slice(0, 96).replace(/@\{(?:machine:)?[a-f0-9]{32}\}/g, "@…").replace(/\s+/g, " ").trim();
      }
    }
  });
}

// Freeze the user's selections before sending. Retries cannot acquire
// a different thread, a new run, or a new scope after a restore.
export function crossReferences(owner: Session, refs: Reference[]): CrossReference[] | string {
  if (new Set(refs.map((ref) => ref.marker)).size > 128) return t.thread.tooManyReferences;
  const unique = new Map<string, CrossReference>();
  const from = machine(owner.id);
  for (const ref of refs) {
    if ("machine" in ref) {
      const target = peer(from, byId(hub.machines, ref.machine));
      if (!target) return t.thread.referenceChanged;
      if (!from?.online || !target.online) return t.thread.needOnline;
      continue;
    }
    const thread = linkedThread(owner.id, ref.thread);
    if (thread?.needs_access) return t.thread.referenceChanged;
    const to = machine(ref.thread);
    if (!thread || !from || !to) return t.thread.referenceChanged;
    if (from.id === to.id && ref.thread === owner.id) continue;
    if (from.id !== to.id && (!from.online || !to.online)) return t.thread.needOnline;
    const marker = ref.thread;
    unique.set(marker, { from: from.id, to: to.id, marker, collaborate: !thread.archived,
      source: threadRevision(owner), target: threadRevision(thread) });
  }
  return [...unique.values()];
}

export function label(id: string, ref: Reference) {
  if ("machine" in ref) {
    const target = peer(machine(id), byId(hub.machines, ref.machine));
    return target ? "@" + machineLabel(target) : t.thread.missing;
  }
  const session = linkedThread(id, ref.thread);
  if (!session) return t.thread.missing;
  return "@" + caption(session, session.project_id !== sessionOf(id)?.project_id);
}

export function visit(id: string, ref: { thread: string }) {
  if (linkedThread(id, ref.thread)) select(ref.thread);
}

type Option = { value: string; label: string; group?: string; note?: string; icon: IconName };
const PAGE = 32;

export function referenceChoices(id: string, input: () => string | undefined) {
  const [page, setPage] = createSignal({ term: "", size: PAGE });
  const open = createMemo(() => input() !== undefined);
  // hub.sessions changes on membership, archive and access updates.
  // Snapshot the titles and order once per opening to keep list positions
  // stable while typing without subscribing to every thread's activity.
  const catalog = createMemo(() => {
    const source = open() && sessionOf(id);
    if (!source || source.archived || source.needs_access) return [];
    const owner = machine(id);
    if (!owner?.endpoint) return [];
    const project = source.project_id;
    const machines = new Map(hub.machines.filter((m) => m.endpoint &&
      (m.id === owner.id || !m.endpoint.isolated && m.online && owner.online)).map((m) => [m.id, m.name]));
    const places = new Map(hub.projects.filter((p) => machines.has(p.machine_id))
      .map((p) => [p.id, { machine: p.machine_id, note: machines.get(p.machine_id) + " / " + projectName(p) }]));
    const sessions = hub.sessions;
    const presets = new Map(hub.presets.map(p => [p.id, p]));
    const peers = hub.machines.flatMap((target) => {
      if (!peer(owner, target) || !owner.online || !target.online) return [];
      const label = machineLabel(target);
      return [{ value: "@{machine:" + target.id + "}", label, group: t.thread.machines, note: target.os,
        icon: "machine" as const, search: [label, target.id, target.os, t.thread.machines].join(" ").toLowerCase() }];
    });
    const threads = untrack(() => sessions.flatMap((thread) => {
      const place = places.get(thread.project_id);
      const preset = presets.get(thread.preset_id);
      if (!place || thread.id === id || thread.needs_access || place.machine !== preset?.machine_id) return [];
      const { note: group } = place;
      const label = caption(thread);
      const value = reference(thread.id);
      const info = qualifiers().has(thread.id) ? [
        thread.forked_from && t.wake.forked, t.cli[preset.cli], clockTime(thread.updated_at * 1000), excerpt(thread.id),
      ] : [];
      const note = [thread.archived && t.side.readOnly, ...info].filter(Boolean).join(" · ");
      const search = [label, group, note, thread.id, thread.worktree].join(" ").toLowerCase();
      return [{ value, label, note, group, archived: !!thread.archived, search,
        icon: thread.archived ? "archive" as const : "conversation" as const,
        local: thread.project_id === project, recent: thread.updated_at }];
    }).sort((a, b) => Number(a.archived) - Number(b.archived) ||
      Number(b.local) - Number(a.local) || a.group.localeCompare(b.group) || b.recent - a.recent));
    return [...peers, ...threads];
  });
  const options = createMemo((): Option[] => {
    const word = input()?.toLowerCase();
    if (word === undefined) return [];
    const rows = catalog().filter((row) => row.search.includes(word));
    const end = page().term === word ? page().size : PAGE;
    const choices: Option[] = rows.slice(0, end);
    if (rows.length > end) choices.push({ value: "/more", icon: "down",
      label: t.thread.moreReferences, note: end + " / " + rows.length });
    return choices;
  });
  const more = () => {
    const size = options().length - 1;
    setPage({ term: input()?.toLowerCase() ?? "", size: size + PAGE });
    return size;
  };
  return { options, more };
}
