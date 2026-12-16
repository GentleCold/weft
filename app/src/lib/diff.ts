// Unified diffs, as the daemon sends them, split into lines for display.

export type DiffLineKind = "add" | "del" | "hunk" | "same";

export interface DiffLine {
  kind: DiffLineKind;
  text: string;
  /** Line numbers in the old and the new file; absent where the line is not. */
  before?: number;
  after?: number;
}

export interface ParsedDiff {
  lines: DiffLine[];
  added: number;
  removed: number;
  truncated: boolean;
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
export const DIFF_LIMIT = 20_000;

export interface DiffGap {
  /** First hidden line on each side, before any expansion. */
  before: number;
  after: number;
  /** The last gap extends to the end of the base blob. */
  count?: number;
}

/** Each gap precedes a hunk, or EOF. Trust neither the hunk lengths nor
 *  the offset between sides until the actual patch lines agree. */
export function diffGaps(lines: DiffLine[]): Map<DiffLine | undefined, DiffGap> | undefined {
  const gaps = new Map<DiffLine | undefined, DiffGap>();
  let before = 1;
  let after = 1;
  let oldEnd = 1;
  let newEnd = 1;
  for (const line of lines) {
    if (line.kind !== "hunk") {
      if (line.kind !== "add") before++;
      if (line.kind !== "del") after++;
      continue;
    }
    const hunk = HUNK.exec(line.text);
    if (!hunk || before !== oldEnd || after !== newEnd) return;
    const removed = Number(hunk[2] ?? 1);
    const added = Number(hunk[4] ?? 1);
    // A zero-length range names the line just before the insertion.
    const left = Number(hunk[1]) + (removed ? 0 : 1);
    const right = Number(hunk[3]) + (added ? 0 : 1);
    const count = left - before;
    oldEnd = left + removed;
    newEnd = right + added;
    if (!Number.isSafeInteger(oldEnd) || !Number.isSafeInteger(newEnd) || count < 0 || count !== right - after) return;
    if (count) gaps.set(line, { before, after, count });
    before = left;
    after = right;
  }
  if (before !== oldEnd || after !== newEnd) return;
  if (before > 1 && after > 1) gaps.set(undefined, { before, after });
  return gaps;
}

/** How many lines a patch adds and removes, as `parseDiff` counts them but
 *  without making the lines: cheap enough to ask of every diff of a session. */
export function diffCounts(patch: string): { added: number; removed: number } {
  const counts = { added: 0, removed: 0 };
  let inside = false;
  for (let at = 0; at < patch.length; at = patch.indexOf("\n", at) + 1 || patch.length) {
    if (patch.startsWith("@@ ", at)) inside = true;
    if (patch[at] === "+" && (inside || !patch.startsWith("+++ ", at))) counts.added++;
    else if (patch[at] === "-" && (inside || !patch.startsWith("--- ", at))) counts.removed++;
  }
  return counts;
}

export function splitRows(lines: DiffLine[]) {
  const rows: { left?: DiffLine; right?: DiffLine }[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (line.kind === "same" || line.kind === "hunk") {
      rows.push({ left: line, right: line });
      index++;
      continue;
    }
    const start = index;
    while (lines[index]?.kind === "del") index++;
    const middle = index;
    while (lines[index]?.kind === "add") index++;
    const count = Math.max(middle - start, index - middle);
    for (let offset = 0; offset < count; offset++) {
      rows.push({
        left: start + offset < middle ? lines[start + offset] : undefined,
        right: middle + offset < index ? lines[middle + offset] : undefined,
      });
    }
  }
  return rows;
}

export function parseDiff(patch: string): ParsedDiff {
  const parsed: ParsedDiff = { lines: [], added: 0, removed: 0, truncated: false };
  let before = 1;
  let after = 1;
  let inside = false;
  const lines = patch.replace(/\n$/, "").split("\n", DIFF_LIMIT + 1);
  parsed.truncated = lines.length > DIFF_LIMIT;
  if (parsed.truncated) lines.pop();
  for (const line of lines) {
    // File headers repeat the path the card already shows.
    if ((!inside && (line.startsWith("--- ") || line.startsWith("+++ "))) || line.startsWith("\\ ")) continue;
    const hunk = HUNK.exec(line);
    if (hunk) {
      inside = true;
      before = Number(hunk[1]);
      after = Number(hunk[3]);
      parsed.lines.push({ kind: "hunk", text: line });
    } else if (line.startsWith("@@")) {
      parsed.lines.push({ kind: "hunk", text: line });
    } else if (line.startsWith("+")) {
      parsed.added++;
      parsed.lines.push({ kind: "add", text: line.slice(1), after: after++ });
    } else if (line.startsWith("-")) {
      parsed.removed++;
      parsed.lines.push({ kind: "del", text: line.slice(1), before: before++ });
    } else {
      const text = line.startsWith(" ") ? line.slice(1) : line;
      parsed.lines.push({ kind: "same", text, before: before++, after: after++ });
    }
  }
  return parsed;
}
