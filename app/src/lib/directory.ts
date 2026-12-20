import type { Project, Session } from "../proto";

/** Keep each live thread in exactly one list, even when its project is folded. */
export function directory(sessions: Session[]) {
  const projects = new Map<string, Session[]>();
  const pinned: Session[] = [];
  for (const session of sessions) {
    if (session.archived) continue;
    if (session.pinned) {
      pinned.push(session);
      continue;
    }
    const group = projects.get(session.project_id);
    if (group) group.push(session);
    else projects.set(session.project_id, [session]);
  }
  return { projects, pinned };
}

export function updatePins(order: string[], id: string, pinned: boolean) {
  const rest = order.filter((other) => other !== id);
  return pinned ? [id, ...rest] : rest;
}

/** Use immutable creation times for unranked pins, including restored threads. */
export function machinePins(pinned: Session[], projects: Project[], order: string[]) {
  const scope = new Set(projects.map((project) => project.id));
  const rank = new Map(order.map((id, i) => [id, i]));
  return pinned.filter((s) => scope.has(s.project_id)).sort((a, b) =>
    (rank.get(a.id) ?? order.length) - (rank.get(b.id) ?? order.length) ||
    b.created_at - a.created_at || a.id.localeCompare(b.id));
}
