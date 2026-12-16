const identifier = /[$_\p{ID_Start}][$\p{ID_Continue}]*/gu;

export type SymbolPosition = { name: string; line: number; column: number };

export function lineNumber(text: string): number {
  let count = 1;
  for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) count++;
  return count;
}

export function wordMotion(rows: string[], line: number, column: number, key: "w" | "b" | "e", count: number) {
  const backward = key === "b";
  for (let index = line - 1; index >= 0 && index < rows.length; index += backward ? -1 : 1) {
    const words = rows[index].matchAll(/[$_\p{ID_Continue}]+|[^\s$_\p{ID_Continue}]+/gu);
    for (const word of backward ? Array.from(words).reverse() : words) {
      const at = word.index + (key === "e" ? word[0].length - 1 : 0);
      if (index === line - 1 && (backward ? at >= column : at <= column)) continue;
      if (--count === 0) return { line: index + 1, column: at };
    }
  }
  if (backward) return { line: 1, column: 0 };
  return { line: rows.length, column: Math.max(0, rows.at(-1)!.length - 1) };
}

export function identifierAt(text: string, offset: number) {
  for (const match of text.matchAll(identifier)) {
    if (match.index > offset) break;
    if (match.index + match[0].length >= offset) return { name: match[0], column: match.index };
  }
}

export function symbolAt(event: MouseEvent, element = event.currentTarget as Element) {
  if (!event.ctrlKey && !event.metaKey && !getSelection()?.isCollapsed) return;
  const point = document.caretPositionFromPoint?.(event.clientX, event.clientY);
  const range = point ? null : document.caretRangeFromPoint?.(event.clientX, event.clientY);
  const node = point?.offsetNode ?? range?.startContainer;
  if (!node || node.nodeType !== Node.TEXT_NODE || !element.contains(node)) return;
  const offset = point?.offset ?? range?.startOffset ?? 0;
  const found = identifierAt(node.textContent ?? "", offset);
  if (!found) return;
  const prefix = document.createRange();
  prefix.selectNodeContents(element);
  prefix.setEnd(node, found.column);
  const before = prefix.toString();
  return { name: found.name, line: lineNumber(before), column: before.length - before.lastIndexOf("\n") - 1 };
}
