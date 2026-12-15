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
}

const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@ ?(.*)$/;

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
  const parsed: ParsedDiff = { lines: [], added: 0, removed: 0 };
  let before = 1;
  let after = 1;
  let inside = false;
  for (const line of patch.replace(/\n$/, "").split("\n")) {
    // File headers repeat the path the card already shows.
    if ((!inside && (line.startsWith("--- ") || line.startsWith("+++ "))) || line.startsWith("\\ ")) continue;
    const hunk = HUNK.exec(line);
    if (hunk) {
      inside = true;
      before = Number(hunk[1]);
      after = Number(hunk[2]);
      // A hunk at the top of the file needs no divider.
      if (parsed.lines.length > 0 || hunk[3]) parsed.lines.push({ kind: "hunk", text: hunk[3] });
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
