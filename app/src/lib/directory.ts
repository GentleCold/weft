import type { Machine, Project, Session } from "../proto";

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

/** Only siblings compete for a position. A fork whose source is outside the list becomes a root. */
export function lineage(sessions: Session[], manual?: string[]) {
  const newest = new Map(sessions.map((session) => [session.id, session.updated_at]));
  const forks = new Map<string, Session[]>();
  const roots: Session[] = [];
  for (const session of sessions) {
    const source = session.forked_from;
    if (source && newest.has(source)) {
      const siblings = forks.get(source);
      if (siblings) siblings.push(session);
      else forks.set(source, [session]);
    } else roots.push(session);
  }
  // Visit parents before their children, then pass the newest timestamp
  // back up each family without recursing through a long chain of forks.
  if (!manual && forks.size) {
    const family = roots.slice();
    for (const session of family) {
      const children = forks.get(session.id);
      if (children) for (const child of children) family.push(child);
    }
    for (let i = family.length - 1; i >= roots.length; i--) {
      const child = family[i];
      const parent = child.forked_from!;
      newest.set(parent, Math.max(newest.get(parent)!, newest.get(child.id)!));
    }
  }
  const rank = manual && new Map(manual.map((id, i) => [id, i]));
  const compare = (a: Session, b: Session) => (rank
    ? (rank.get(a.id) ?? -1) - (rank.get(b.id) ?? -1) || b.created_at - a.created_at
    : newest.get(b.id)! - newest.get(a.id)!) || a.id.localeCompare(b.id);
  roots.sort(compare);
  for (const children of forks.values()) children.sort(compare);
  const depths = new Map<string, number>();
  const siblings = (row: Session) => row.forked_from && newest.has(row.forked_from)
    ? forks.get(row.forked_from)! : roots;
  // Walk the same tree for display and for a move, replacing just one set of siblings.
  const flatten = (move?: { from: Session[]; to: Session[] }) => {
    const sorted = (rows: Session[]) => rows === move?.from ? move.to : rows;
    const order: Session[] = [];
    const stack = sorted(roots).slice().reverse();
    while (stack.length) {
      const session = stack.pop()!;
      order.push(session);
      const branch = forks.get(session.id);
      if (!branch) continue;
      const children = sorted(branch);
      const depth = (depths.get(session.id) ?? 0) + 1;
      for (let i = children.length - 1; i >= 0; i--) {
        if (!move) depths.set(children[i].id, depth);
        stack.push(children[i]);
      }
    }
    return order;
  };
  const reorder = (rows: Session[], ids: string[]) => {
    const lookup = new Map(rows.map((s) => [s.id, s]));
    return flatten({ from: rows, to: ids.map((id) => lookup.get(id)!) }).map((s) => s.id);
  };
  const order = flatten();
  // Hovering any descendant targets its whole branch at the dragged thread's level.
  const branch = (dragged: string, over: string) => {
    if (!forks.size) return;
    const depth = depths.get(dragged) ?? 0;
    let first = order.findIndex((row) => row.id === over);
    while (first >= 0 && (depths.get(order[first].id) ?? 0) > depth) first--;
    if (first < 0) return;
    let last = order[first].id;
    while (forks.has(last)) last = forks.get(last)!.at(-1)!.id;
    return { first: order[first].id, last };
  };
  return { order, depths, siblings, reorder, branch };
}

type PinOrder = { pin_order: string[]; pin_ranks: number[] };

/** A machine owns only its own thread IDs. Ranks let their rows interleave across machines. */
export function pinOrders(ids: string[], owner: (id: string) => string | undefined) {
  const orders = new Map<string, PinOrder>();
  for (const [index, id] of ids.entries()) {
    const machine = owner(id);
    if (!machine) return;
    let order = orders.get(machine);
    if (!order) {
      order = { pin_order: [], pin_ranks: [] };
      orders.set(machine, order);
    }
    order.pin_order.push(id);
    order.pin_ranks.push(ids.length - index);
  }
  return orders;
}

export function updatePins(machine: Machine, id: string, pinned: boolean, machines: Iterable<Machine>): PinOrder {
  const pin_order = [...machine.pin_order ?? []];
  const pin_ranks = [...machine.pin_ranks ?? []];
  const at = pin_order.indexOf(id);
  if (at >= 0) {
    pin_order.splice(at, 1);
    pin_ranks.splice(at, 1);
  }
  if (pinned) {
    let highest = 0;
    for (const entry of machines) highest = Math.max(highest, entry.pin_ranks?.[0] ?? 0);
    pin_order.unshift(id);
    pin_ranks.unshift(highest + 1);
  }
  return { pin_order, pin_ranks };
}

/** Order preferences cannot add a thread, move it to another owner or hide an unranked pin. */
export function orderedPins(pinned: Session[], projects: Project[], machines: Machine[]) {
  if (!pinned.length) return [];
  const owners = new Map(projects.map((p) => [p.id, p.machine_id]));
  const scopes = new Map(machines.map((machine, index) => [machine.id, {
    index, ranks: machine.pin_ranks, local: new Map(machine.pin_order?.map((id, i) => [id, i])),
  }]));
  const rows = [];
  for (const session of pinned) {
    const owner = scopes.get(owners.get(session.project_id) ?? "");
    if (!owner) continue;
    const local = owner.local.get(session.id) ?? owner.local.size;
    rows.push({ session, machine: owner.index, local, rank: owner.ranks?.[local] ?? 0 });
  }
  rows.sort((a, b) => b.rank - a.rank || a.machine - b.machine || a.local - b.local ||
    b.session.created_at - a.session.created_at || a.session.id.localeCompare(b.session.id));
  return rows.map((row) => row.session);
}
