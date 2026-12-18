import { markdownLanguage } from "@codemirror/lang-markdown";
import { createMemo, createSignal, untrack } from "solid-js";

import { byId } from "../lib/list";
import { projectName } from "../lib/names";
import type { IconName } from "../lib/icons";
import type { Session } from "../proto";
import { t } from "../strings";
import { hub, sessionOf, threadRevision } from "./hub";
import type { CrossReference } from "./outbox";
import { openNote } from "./thread";
import { seek, select } from "./ui";

export interface Reference {
  marker: string;
  at: number;
  thread: string;
  message?: string;
  version?: number;
}

export const reference = (id: string, message?: string) => "@{" + id + (message ? "#" + message : "") + "}";
export const noteReference = (id: string, version: number) => "@{" + id + "~" + version + "}";

export function references(text: string): Reference[] {
  if (!text.includes("@{")) return [];
  const tree = markdownLanguage.parser.parse(text);
  const refs: Reference[] = [];
  for (const match of text.matchAll(/@\{([0-9a-f]{32})(?:#([^{}\s]{1,512})|~([1-9][0-9]{0,3}))?\}/g)) {
    const [marker, thread, message, number] = match;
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
    refs.push({ marker, at, thread, message, version: number ? Number(number) : undefined });
  }
  return refs;
}

// A link from an isolated workspace may point out. Other machines cannot
// browse it as a target. Same-machine passages do not need a relay grant.
function machine(id: string) {
  return byId(hub.machines, byId(hub.presets, sessionOf(id)?.preset_id)?.machine_id);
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
const repeated = createMemo(() => {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const thread of hub.sessions) {
    const key = titleKey(thread);
    if (seen.has(key)) duplicates.add(key);
    else seen.add(key);
  }
  return duplicates;
});

function caption(thread: Session) {
  const title = thread.title || t.side.untitled;
  return thread.forked_from || repeated().has(titleKey(thread)) ? thread.id.slice(-8) + " · " + title : title;
}

export function address(thread: Session) {
  const project = byId(hub.projects, thread.project_id);
  return [machine(thread.id)?.name, project && projectName(project), caption(thread)]
    .filter(Boolean).join(" / ");
}

// Freeze the user's selections before sending. Retries cannot acquire
// a different thread, a new run, or a new scope after a restore.
export function crossReferences(owner: Session, refs: Reference[]): CrossReference[] | string {
  if (new Set(refs.map((ref) => ref.marker)).size > 128) return t.thread.tooManyReferences;
  const unique = new Map<string, CrossReference>();
  const from = machine(owner.id);
  for (const ref of refs) {
    const thread = linkedThread(owner.id, ref.thread);
    if (thread?.needs_access) return t.thread.referenceChanged;
    const to = machine(ref.thread);
    if (!thread || !from || !to) return t.thread.referenceChanged;
    if (from.id === to.id && (ref.thread === owner.id ||
      !thread.archived && ref.marker !== reference(ref.thread))) continue;
    if (from.id !== to.id && (!from.online || !to.online)) return t.thread.needOnline;
    const marker = ref.marker.slice(2, -1);
    unique.set(marker, { from: from.id, to: to.id, marker, collaborate: marker === thread.id && !thread.archived,
      source: threadRevision(owner), target: threadRevision(thread) });
  }
  return [...unique.values()];
}

export function label(id: string, ref: Reference) {
  const session = linkedThread(id, ref.thread);
  if (!session) return t.thread.missing;
  const name = session.project_id === sessionOf(id)?.project_id ? caption(session) : address(session);
  const location = ref.version ? t.thread.note + " v" + ref.version : ref.message ? t.thread.message : "";
  return "@" + name + (location ? " · " + location : "");
}

export function visit(id: string, ref: Reference) {
  if (!linkedThread(id, ref.thread)) return;
  if (ref.message) seek(ref.thread, ref.message);
  else {
    select(ref.thread);
    if (ref.version) openNote(ref.thread, ref.version);
  }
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
    const owners = new Map(hub.presets.map((preset) => [preset.id, preset.machine_id]));
    return untrack(() => sessions.flatMap((thread) => {
      const place = places.get(thread.project_id);
      if (!place || thread.id === id || thread.needs_access ||
          place.machine !== owners.get(thread.preset_id)) return [];
      const { note } = place;
      const label = caption(thread);
      const value = reference(thread.id);
      return [{ value, label, note, archived: !!thread.archived, search: (label + " " + note + " " + thread.id).toLowerCase(),
        local: thread.project_id === project, recent: thread.updated_at }];
    }).sort((a, b) => Number(a.archived) - Number(b.archived) ||
      Number(b.local) - Number(a.local) || a.note.localeCompare(b.note) || b.recent - a.recent));
  });
  const options = createMemo((): Option[] => {
    const word = input()?.toLowerCase();
    if (word === undefined) return [];
    const rows = catalog().filter((row) => row.search.includes(word));
    const end = page().term === word ? page().size : PAGE;
    const choices: Option[] = rows.slice(0, end).map(({ value, label, note, archived }) =>
      ({ value, label, group: note, note: archived ? t.side.readOnly : undefined,
        icon: archived ? "archive" : "conversation" }));
    if (rows.length > end) choices.push({ value: "/more", icon: "down",
      label: t.thread.moreThreads, note: end + " / " + rows.length });
    return choices;
  });
  const more = () => {
    const size = options().length - 1;
    setPage({ term: input()?.toLowerCase() ?? "", size: size + PAGE });
    return size;
  };
  return { options, more };
}
