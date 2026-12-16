import { syntaxTree } from "@codemirror/language";
import type { ChangeSpec, Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";

function entry(doc: Text, n: number) {
  const line = doc.line(n);
  const prefix = /^( *)(?:(\d{1,9})([.)])|([-+*]))( +)/.exec(line.text);
  if (!prefix) return;
  const [, pad, count, delimiter, bullet] = prefix;
  return { line, depth: pad.length, mark: delimiter ?? bullet, number: Number(count) || 0,
    digits: count?.length ?? 0, textAt: prefix[0].length };
}

/** Move an item with its children. In Markdown a child begins under
 * its parent's text. The marker may occupy two, three or more columns. */
export function listIndent(view: EditorView, out: boolean) {
  const { state } = view;
  const { doc, selection } = state;
  const { from, to } = selection.main;
  const first = doc.lineAt(from).number;
  const item = entry(doc, first);
  if (!item) return false;
  const node = syntaxTree(state).resolveInner(item.line.from + item.depth, 1);
  if (node.name !== "ListMark") return false;
  const depth = item.depth;
  const above = [];
  for (let n = first - 1; n > 0; n--) {
    const row = entry(doc, n);
    if (!row) break;
    above.push(row);
    if (row.depth < depth || !out && row.depth === depth) break;
  }
  const parent = above.find((r) => out ? r.depth < depth : r.depth === depth);
  const target = out ? parent?.depth ?? Math.max(0, depth - 2) : parent?.textAt ?? depth + 2;
  if (target === depth) return true;
  const last = doc.lineAt(Math.max(from, to - 1)).number;
  const changes: ChangeSpec[] = [];
  const siblings = new Map<number, { mark: string; number: number }>();
  const remember = (level: number, mark: string, number: number) => {
    for (const seen of siblings.keys()) if (seen > level) siblings.delete(seen);
    siblings.set(level, { mark, number });
  };
  for (const row of above.reverse()) remember(row.depth, row.mark, row.number);

  let moving = true;
  for (let n = first; n <= doc.lines; n++) {
    const row = entry(doc, n);
    const line = doc.line(n);
    if (!row) {
      if (!moving || !line.text.trim() || line.text.search(/\S/) <= depth) break;
      const amount = target - depth;
      changes.push(amount > 0 ? { from: line.from, insert: " ".repeat(amount) } :
        { from: line.from, to: line.from - amount });
      continue;
    }
    if (n > last && row.depth <= depth) moving = false;
    if (row.depth < Math.min(target, depth) || moving && row.depth < depth) break;
    const level = row.depth + (moving ? target - depth : 0);
    const prior = siblings.get(level);
    let number = row.number;
    if (row.digits && (level === depth || level === target)) {
      if (prior?.mark === row.mark) number = prior.number + 1;
      else if (moving && row.depth === depth) number = 1;
    }
    remember(level, row.mark, number);
    if (level === row.depth && number === row.number) continue;
    changes.push({ from: line.from, to: line.from + row.depth + row.digits,
      insert: " ".repeat(level) + (row.digits ? number : "") });
  }
  view.dispatch({ changes, scrollIntoView: true, userEvent: "input.indent" });
  return true;
}
