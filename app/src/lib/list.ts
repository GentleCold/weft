// Lists of records that carry an `id`, as the hub sends them.

import { reconcile } from "solid-js";

export function byId<T extends { id: string }>(list: T[], id: string | undefined): T | undefined {
  return list.find((entry) => entry.id === id);
}

/** Replaces the entry with the same id, in place, or appends the value. */
export function upsertById<T extends { id: string }>(list: T[], value: T): void {
  const held = byId(list, value.id);
  if (held) reconcile(value, "id")(held);
  else list.push(value);
}

export function removeById<T extends { id: string }>(list: T[], id: string): void {
  const at = list.findIndex((entry) => entry.id === id);
  if (at >= 0) list.splice(at, 1);
}

/** First position at or beyond the requested value in a sorted list. */
export function lowerBound(values: readonly number[], value: number): number {
  let left = 0, right = values.length;
  while (left < right) {
    const mid = (left + right) >>> 1;
    if (values[mid] < value) left = mid + 1;
    else right = mid;
  }
  return left;
}
