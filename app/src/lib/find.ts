import type { MessageHit, Passage } from "../proto";
import type { DiffRow } from "./diffContext";

export const HIT_LIMIT = 2000;

export function literal(term: string) {
  return new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
}

export interface PatchHit {
  row: number;
  right: boolean;
  start: number;
  end: number;
}

/** Keep display order across the whole patch. Identical context on both sides is one stop. */
export function patchHits(rows: DiffRow[], term: string): PatchHit[] {
  const hits: PatchHit[] = [];
  if (!term) return hits;
  const pattern = literal(term);
  for (const [row, { left, right }] of rows.entries()) {
    for (const line of right && right !== left ? [left, right] : [left]) {
      if (!line || line.kind === "hunk") continue;
      for (const match of line.text.matchAll(pattern)) {
        hits.push({ row, right: line !== left, start: match.index, end: match.index + match[0].length });
        if (hits.length === HIT_LIMIT) return hits;
      }
    }
  }
  return hits;
}

/** Ask for one lookahead row. The daemon reads backwards up to 32
 * matches and returns each page in chronological order. */
export function threadPage(id: string, messages: Passage[]) {
  const hits: MessageHit[] = messages.slice(-31).reverse().map(({ id: item_id, user, source, at, text }) => ({
    session_id: id, item_id, user, source, at, excerpt: text,
  }));
  return { hits, before: messages.length === 32 ? messages[1].ordinal : undefined };
}

/** A piece of a text; `hit` when it is what was searched for. */
export interface Piece {
  text: string;
  hit: boolean;
}

/** `text` in pieces, every place `needle` stands in it marked. */
export function pieces(text: string, needle: string): Piece[] {
  const [low, want] = [text.toLowerCase(), needle.trim().toLowerCase()];
  // A letter whose lower case is longer would shift the places: then nothing is marked.
  if (!want || low.length !== text.length) return [{ text, hit: false }];
  const found: Piece[] = [];
  let from = 0;
  for (let at = low.indexOf(want); at >= 0; at = low.indexOf(want, from)) {
    if (at > from) found.push({ text: text.slice(from, at), hit: false });
    from = at + want.length;
    found.push({ text: text.slice(at, from), hit: true });
  }
  if (from < text.length) found.push({ text: text.slice(from), hit: false });
  return found;
}
