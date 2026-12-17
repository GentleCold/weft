import type { ContextUsage } from "../proto";

export const MAX_TOKENS = 1_000_000;

export function tokenLimit(text: string): number | undefined {
  const value = text.trim();
  if (!/^\d+$/.test(value)) return;
  const count = Number(value);
  return count > 0 && count <= MAX_TOKENS ? count : undefined;
}

/** A preference can lower the warning point, never expand a reported window. */
export function contextScale(reading: ContextUsage, limit?: number) {
  const custom = !!limit && (!reading.window || limit < reading.window);
  const size = custom ? limit : reading.window;
  if (!size) return;
  const percent = reading.used * 100 / size;
  const label = percent > 999 ? ">999%" : percent > 0 && percent < 1 ? "<1%" :
    percent > 99 && percent < 100 ? ">99%" : percent > 100 && percent < 101 ? ">100%" :
      Math.round(percent) + "%";
  return { custom, percent, label, full: reading.used >= size };
}
