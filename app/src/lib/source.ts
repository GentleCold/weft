// Markdown shown as its source, set as it will read: what the user typed,
// every character of it, with the marks quieter and what they mark set as
// what it is. The message box does this while the text is typed
// (`lib/editor.ts`); `sourceHtml` does it for a message that was sent.

import { markdownLanguage } from "@codemirror/lang-markdown";
import type { SyntaxNode } from "@lezer/common";

import type { ReviewRange } from "../proto";
import { escapeHtml } from "./html";

/** The class a node of the Markdown tree is set with. */
export const INLINE: Record<string, string> = {
  StrongEmphasis: "cm-strong",
  Emphasis: "cm-em",
  Strikethrough: "cm-strike",
  InlineCode: "cm-code",
  Link: "cm-link",
  URL: "cm-url",
  EmphasisMark: "cm-mark",
  CodeMark: "cm-mark",
  LinkMark: "cm-mark",
  StrikethroughMark: "cm-mark",
  HeaderMark: "cm-mark",
  CodeInfo: "cm-mark",
  HorizontalRule: "cm-mark",
};
export const HEADING = /^ATXHeading(\d)$/;
export const isCodeBlock = (name: string) => name === "FencedCode" || name === "CodeBlock";
export const inlineMark = (name: string, parent?: string) =>
  name === "EmphasisMark" || name === "StrikethroughMark" || (name === "CodeMark" && parent === "InlineCode");

// Only call these for parser-confirmed markers. A literal ">" in code
// or in a comparison occupies its normal place in the text.
export const markerSpace = (next?: string) => Number(next === " " || next === "\t");
export const taskClass = (marker: string) => marker.toLowerCase() === "[x]" ? "cm-task done" : "cm-task";

/** Measure sibling numbers once per list, independently of nested lists. */
export function listLayout() {
  const widths = new Map<number, number>();
  return (prefix: string, mark: SyntaxNode) => {
    const next = mark.nextSibling;
    const task = next?.name === "Task" ? next.getChild("TaskMarker") : null;
    const list = mark.parent?.parent;
    const ordered = list?.name === "OrderedList";
    let width = 1.45;
    if (ordered) {
      let digits = widths.get(list.from);
      if (!digits) {
        digits = 1;
        for (let item = list.firstChild; item; item = item.nextSibling) {
          const number = item.getChild("ListMark");
          if (number) digits = Math.max(digits, number.to - number.from - 1);
        }
        widths.set(list.from, digits);
      }
      width = Math.max(1.55, digits * .65 + .8) + (task ? 1.45 : 0);
    }
    // Quote rails have their own padding. Cap deep nesting in narrow panes.
    const indent = prefix.replace(/>[ \t]?/g, "").replace(/\t/g, "    ").length;
    const lead = (width + Math.min(6, indent * .6)).toFixed(2) + "em";
    const name = ordered ? "cm-number" : task ? "cm-task-prefix" : "cm-bullet";
    return { name, lead, task };
  };
}

interface Span {
  from: number;
  to: number;
  name: string;
}

/** `text` as lines of escaped text in spans: no markup of the text's own
 *  gets through. */
export function sourceHtml(text: string, slots: readonly number[] = []): string {
  const layoutFor = listLayout();
  const starts = [0];
  for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) starts.push(at + 1);
  const lineAt = (position: number) => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (starts[middle] <= position) low = middle;
      else high = middle - 1;
    }
    return low;
  };
  const spans: Span[] = [];
  const classes: string[][] = starts.map(() => []);
  // A list item, by the line its mark is on: where its text begins, and how
  // wide what stands before the text is taken to be.
  const items = new Map<number, { text: number; lead: string }>();
  const eachLine = (from: number, to: number, name: (first: boolean, last: boolean) => string) => {
    const first = lineAt(from);
    const last = lineAt(Math.max(from, to - 1));
    for (let at = first; at <= last; at++) classes[at].push(name(at === first, at === last));
  };
  markdownLanguage.parser.parse(text).iterate({
    enter(node) {
      const { name, from, to } = node;
      if (name === "HeaderMark" && node.node.parent?.name.startsWith("ATXHeading")) {
        spans.push({ from, to: text[to] === " " ? to + 1 : to, name: "cm-heading-prefix" });
        return;
      }
      if (name === "QuoteMark") {
        spans.push({ from, to: to + markerSpace(text[to]), name: "cm-quote-prefix" });
        return;
      }
      if (inlineMark(name, node.node.parent?.name)) {
        spans.push({ from, to, name: "cm-delimiter" });
        return;
      }
      if (name === "TaskMarker") {
        spans.push({ from, to, name: taskClass(text.slice(from, to)) });
        const item = items.get(lineAt(from));
        if (item) item.text = to + markerSpace(text[to]);
        return;
      }
      const inline = INLINE[name];
      if (inline && to > from) spans.push({ from, to, name: inline });
      const heading = HEADING.exec(name);
      if (heading) classes[lineAt(from)].push(`cm-h cm-h${heading[1]}`);
      else if (name === "Blockquote") eachLine(from, to, () => "cm-quote");
      else if (isCodeBlock(name)) {
        eachLine(from, to, (first, last) => `cm-fence${first ? " cm-fence-first" : ""}${last ? " cm-fence-last" : ""}`);
      } else if (name === "ListMark" && to > from) {
        const line = lineAt(from);
        const layout = layoutFor(text.slice(starts[line], from), node.node);
        const end = to + markerSpace(text[to]);
        spans.push({ from, to: layout.name === "cm-task-prefix" ? end : to, name: layout.name });
        items.set(line, { text: end, lead: layout.lead });
      }
    },
  });
  // The spans come outer first, in the order they begin: a stack closes them.
  // Only the caller's object positions become slots. Literal characters in
  // a message, including an object replacement character, remain plain text.
  let slot = 0;
  const escaped = (from: number, to: number) => {
    let result = "";
    while (slots[slot] < to) {
      result += escapeHtml(text.slice(from, slots[slot])) + "<span data-inline></span>";
      from = slots[slot++] + 1;
    }
    return result + escapeHtml(text.slice(from, to));
  };
  let firstSpan = 0;
  const emit = (from: number, to: number) => {
    let html = "";
    let at = from;
    const open: number[] = [];
    const shut = (until: number) => {
      while (open.length > 0 && open[open.length - 1] <= until) {
        const end = open.pop()!;
        html += `${escaped(at, end)}</span>`;
        at = end;
      }
    };
    while (firstSpan < spans.length && spans[firstSpan].to <= from) firstSpan++;
    for (let i = firstSpan; i < spans.length && spans[i].from < to; i++) {
      const span = spans[i];
      if (span.to <= from) continue;
      const start = Math.max(span.from, from);
      shut(start);
      html += `${escaped(at, start)}<span class="${span.name}">`;
      at = start;
      open.push(Math.min(span.to, to));
    }
    shut(to);
    return html + escaped(at, to);
  };
  return starts
    .map((start, index) => {
      const end = index + 1 < starts.length ? starts[index + 1] - 1 : text.length;
      const item = items.get(index);
      const row = classes[index];
      const nested = row.indexOf("cm-quote") !== row.lastIndexOf("cm-quote");
      const name = ["cm-line", ...row, ...(nested ? ["cm-nested-quote"] : [])].join(" ");
      if (!item) return `<div class="${name}">${emit(start, end) || "<br>"}</div>`;
      // A list item: its mark in a box of a set width, so that the lines the
      // text wraps onto start under the text.
      const split = Math.min(item.text, end);
      const lead = `<span class="cm-lead">${emit(start, split)}</span>`;
      return `<div class="${name} cm-item" style="--lead: ${item.lead}">${lead}${emit(split, end)}</div>`;
    })
    .join("");
}

export function codeQuote(text: string) {
  let width = 3;
  for (const run of text.matchAll(/`+/g)) width = Math.max(width, run[0].length + 1);
  const fence = "`".repeat(width);
  return [fence, text, fence].join("\n");
}

/** Keep a comparison legible in plain-text prompts and CLI history. */
export function revisionLabel(commit?: string, range?: ReviewRange) {
  if (!commit) return "";
  const from = range ? range.base.slice(0, 12) + ".." : "";
  return " @ " + from + commit.slice(0, 12);
}
