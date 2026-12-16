// Small display helpers.

import { createSignal } from "solid-js";

import { t } from "../strings";

export function branchLabel(name: string): string {
  return name.replace(/^(weft\/[a-f0-9]{7})[a-f0-9]{25}$/, "$1");
}

const [clock, setClock] = createSignal(Date.now() / 1000);
window.setInterval(() => setClock(Date.now() / 1000), 30_000);

/** "刚刚", "5 分钟前", "3 小时前", then the date. `at` is in seconds. */
export function relativeTime(at: number, now: number = clock()): string {
  const seconds = Math.max(0, now - at);
  if (seconds < 60) return t.time.now;
  if (seconds < 3600) return t.time.minutes(Math.floor(seconds / 60));
  if (seconds < 86400) return t.time.hours(Math.floor(seconds / 3600));
  const date = new Date(at * 1000);
  return `${date.getMonth() + 1}-${String(date.getDate()).padStart(2, "0")}`;
}

/** When something happened, as a clock reads: "14:05" today, "12-03 14:05"
 *  this year, the year before it otherwise. `at` is in milliseconds. */
export function clockTime(at: number, now: Date = new Date()): string {
  const date = new Date(at);
  const two = (value: number) => String(value).padStart(2, "0");
  const time = `${two(date.getHours())}:${two(date.getMinutes())}`;
  if (date.toDateString() === now.toDateString()) return time;
  const day = `${two(date.getMonth() + 1)}-${two(date.getDate())} ${time}`;
  return date.getFullYear() === now.getFullYear() ? day : `${date.getFullYear()}-${day}`;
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

/** How long an answer took: 38 → "38 ms", 1240 → "1.2 s". */
export function delayText(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}

/** How long a turn ran: 12 000 → "12 秒", 133 000 → "2 分 13 秒", then hours and minutes. */
export function spanText(ms: number): string {
  if (ms > 0 && ms < 1000) return t.usage.milliseconds(Math.round(ms));
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return t.time.spanSeconds(seconds);
  if (seconds < 3600) return t.time.spanMinutes(Math.floor(seconds / 60), seconds % 60);
  return t.time.spanHours(Math.floor(seconds / 3600), Math.floor((seconds % 3600) / 60));
}

/** 900 → "900 B", 2048 → "2.0 KB", 5 242 880 → "5.0 MB". */
export function compactBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
