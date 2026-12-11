// Unified diffs, as the daemon sends them, split into lines for display.

export type DiffLineKind = "add" | "del" | "hunk" | "same";

export interface DiffLine {
  kind: DiffLineKind;
  text: string;
}

export interface ParsedDiff {
  lines: DiffLine[];
  added: number;
  removed: number;
}

export function parseDiff(patch: string): ParsedDiff {
  const parsed: ParsedDiff = { lines: [], added: 0, removed: 0 };
  for (const line of patch.replace(/\n$/, "").split("\n")) {
    // File headers repeat the path the card already shows.
    if (line.startsWith("--- ") || line.startsWith("+++ ") || line.startsWith("\\ ")) continue;
    if (line.startsWith("@@")) {
      parsed.lines.push({ kind: "hunk", text: line });
    } else if (line.startsWith("+")) {
      parsed.added++;
      parsed.lines.push({ kind: "add", text: line.slice(1) });
    } else if (line.startsWith("-")) {
      parsed.removed++;
      parsed.lines.push({ kind: "del", text: line.slice(1) });
    } else {
      parsed.lines.push({ kind: "same", text: line.startsWith(" ") ? line.slice(1) : line });
    }
  }
  return parsed;
}
