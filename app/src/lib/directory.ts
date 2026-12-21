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
