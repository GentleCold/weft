import type { DiffRow } from "./diffContext";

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

export type PatchPosition = { line: number; before: boolean; column?: number };

/** Visit source cells in display order, including both sides of a split row.
 * Line coordinates survive scrolling, remounts and expanded context. */
export function patchWord(rows: DiffRow[], split: boolean, backward: boolean, from?: PatchPosition) {
  const width = split ? 2 : 1;
  const length = rows.length * width;
  if (!length) return;
  const row = from ? rows.findIndex(({ left, right }) =>
    (from.before ? left?.before : (split ? right : left)?.after) === from.line) : -1;
  const start = row < 0 ? (backward ? length - 1 : 0) : row * width + Number(split && !from?.before);
  for (let i = 0; i <= length; i++) {
    const cell = (start + (backward ? length - i : i)) % length;
    const index = Math.floor(cell / width);
    const line = cell % width ? rows[index].right : rows[index].left;
    if (!line) continue;
    const before = split ? cell % width === 0 : !line.after;
    const number = before ? line.before : line.after;
    if (!number) continue;
    const words = line.text.matchAll(identifier);
    for (const word of backward ? Array.from(words).reverse() : words) {
      if (!i && row >= 0 && from?.column !== undefined &&
          (backward ? word.index >= from.column : word.index <= from.column)) continue;
      if (word[0].length <= 256) {
        return { index, token: { name: word[0], line: number, column: word.index, before } };
      }
    }
  }
}

export function symbolAt(event: MouseEvent, element = event.currentTarget as Element) {
  if (!event.ctrlKey && !event.metaKey && !getSelection()?.isCollapsed) return;
  const point = document.caretPositionFromPoint?.(event.clientX, event.clientY);
  const range = point ? null : document.caretRangeFromPoint?.(event.clientX, event.clientY);
  const node = point?.offsetNode ?? range?.startContainer;
  if (!node || node.nodeType !== Node.TEXT_NODE || !element.contains(node)) return;
  const offset = point?.offset ?? range?.startOffset ?? 0;
  // Syntax highlighting and find marks can split one identifier across
  // several nodes. Resolve the caret against the complete source line.
  const prefix = document.createRange();
  prefix.selectNodeContents(element);
  prefix.setEnd(node, offset);
  const before = prefix.toString();
  const text = element.textContent ?? "";
  const start = before.lastIndexOf("\n") + 1;
  const end = text.indexOf("\n", before.length);
  const found = identifierAt(text.slice(start, end < 0 ? undefined : end), before.length - start);
  if (found) return { ...found, line: lineNumber(before) };
}

// A modifier can be released between pointerdown and click. The trailing
// click still belongs to the jump, even if its modifier flags are now off.
export function symbolGesture() {
  let modified = false;
  return {
    press(event: PointerEvent) {
      modified = event.button === 0 && (event.ctrlKey || event.metaKey);
      return modified && !event.defaultPrevented && !document.documentElement.hasAttribute("data-space");
    },
    plain(event: MouseEvent) {
      return !modified && !event.ctrlKey && !event.metaKey && !event.defaultPrevented &&
        !document.documentElement.hasAttribute("data-space");
    },
  };
}
