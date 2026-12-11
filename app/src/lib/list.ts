// Lists of records that carry an `id`, as the hub sends them.

export function byId<T extends { id: string }>(list: T[], id: string | undefined): T | undefined {
  return list.find((entry) => entry.id === id);
}

/** Replaces the entry with the same id, in place, or appends the value. */
export function upsertById<T extends { id: string }>(list: T[], value: T): void {
  const held = byId(list, value.id);
  if (held) Object.assign(held, value);
  else list.push(value);
}

export function removeById<T extends { id: string }>(list: T[], id: string): void {
  const at = list.findIndex((entry) => entry.id === id);
  if (at >= 0) list.splice(at, 1);
}
