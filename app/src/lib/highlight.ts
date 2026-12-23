// Visible readers share one CSS highlight. Remove only this reader's ranges.
export function highlight(ranges: Range[], name = "weft-review") {
  if (!ranges.length || !CSS.highlights || typeof Highlight === "undefined") return;
  const mark = CSS.highlights.get(name) ?? new Highlight();
  for (const range of ranges) mark.add(range);
  CSS.highlights.set(name, mark);
  return () => {
    for (const range of ranges) mark.delete(range);
    if (!mark.size) CSS.highlights.delete(name);
  };
}
