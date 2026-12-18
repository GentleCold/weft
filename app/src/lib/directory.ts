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

/** Pins from another device have no local position yet. Use immutable
 *  creation times so activity and project reordering never move them. */
export function machinePins(pinned: Session[], projects: Project[], order: string[]) {
  const scope = new Set(projects.map((project) => project.id));
  const rank = new Map(order.map((id, i) => [id, i]));
  return pinned.filter((s) => scope.has(s.project_id)).sort((a, b) =>
    (rank.get(a.id) ?? order.length) - (rank.get(b.id) ?? order.length) ||
    b.created_at - a.created_at || a.id.localeCompare(b.id));
}
