import type { LineHit } from "../proto";

const identifier = /[$_\p{ID_Start}][$\p{ID_Continue}]*/gu;

export type SymbolPosition = { name: string; line: number; column: number };

export function identifierAt(text: string, offset: number) {
  for (const match of text.matchAll(identifier)) {
    if (match.index > offset) break;
    if (match.index + match[0].length >= offset) return { name: match[0], column: match.index };
  }
}

export function symbolAt(event: MouseEvent, element = event.currentTarget as Element) {
  if (!getSelection()?.isCollapsed) return;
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
  const lines = prefix.toString().split("\n");
  return { name: found.name, line: lines.length, column: lines.at(-1)!.length };
}

export function classify(name: string, lines: LineHit[]) {
  const escaped = name.replaceAll("$", "\\$");
  const exact = new RegExp(`(?:^|[^$\\p{ID_Continue}])${escaped}(?![$\\p{ID_Continue}])`, "u");
  const declared = /(?:^|\s)(?:fn|def|function\s*\*?|func|class|struct|enum|type|interface|trait|const|let|var|static|mod|val|mut|record|namespace|alias|macro_rules!)\s+$/;
  const definitions: LineHit[] = [];
  const references: LineHit[] = [];
  for (const line of lines) {
    const match = exact.exec(line.text);
    if (!match) continue;
    const index = match.index + match[0].length - name.length;
    const left = line.text.slice(0, index).trimStart();
    const right = line.text.slice(index + name.length).trimStart();
    const assignment = !left && /^(?::=|=(?!=|>))/.test(right);
    const method = !/^(return|throw|new|await|if|while|switch)\b/.test(left) &&
      /^(?:[\w<>?*\[\]]+\s+)*$/.test(left) && /^\([^;]*\)\s*(?::[^=]+)?\s*\{/.test(right);
    const binding = /(?:^|[(,])\s*(?:mut\s+)?$/.test(left) && /^:\s*[\w&]/.test(right);
    const isDefinition = declared.test(left) || assignment || method || binding;
    (isDefinition ? definitions : references).push(line);
  }
  return { definitions, references };
}
