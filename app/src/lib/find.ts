// Where something searched for stands in a text, whatever its case.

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
