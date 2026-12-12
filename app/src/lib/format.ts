// Small display helpers.

import { t } from "../strings";

/** "刚刚", "5 分钟前", "3 小时前", then the date. `at` is in seconds. */
export function relativeTime(at: number, now: number = Date.now() / 1000): string {
  const seconds = Math.max(0, now - at);
  if (seconds < 60) return t.time.now;
  if (seconds < 3600) return t.time.minutes(Math.floor(seconds / 60));
  if (seconds < 86400) return t.time.hours(Math.floor(seconds / 3600));
  const date = new Date(at * 1000);
  return `${date.getMonth() + 1}-${String(date.getDate()).padStart(2, "0")}`;
}

/** What went wrong, in words: an error's message, or whatever else was thrown. */
export function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 950 → "950", 12 345 → "12.3k", 1 234 567 → "1.2M". */
export function compactNumber(value: number): string {
  if (value < 1000) return String(value);
  if (value < 1_000_000) return `${(value / 1000).toFixed(1)}k`;
  return `${(value / 1_000_000).toFixed(1)}M`;
}

/** 900 → "900 B", 2048 → "2.0 KB", 5 242 880 → "5.0 MB". */
export function compactBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
