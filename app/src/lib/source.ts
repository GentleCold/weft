// Markdown shown as its source, set as it will read: what the user typed,
// every character of it, with the marks quieter and what they mark set as
// what it is. The message box does this while the text is typed
// (`lib/editor.ts`); `sourceHtml` does it for a message that was sent.

import { markdownLanguage } from "@codemirror/lang-markdown";

import type { ReviewRange } from "../proto";
import { escapeHtml } from "./format";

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
  QuoteMark: "cm-mark",
  CodeInfo: "cm-mark",
  HorizontalRule: "cm-mark",
  TaskMarker: "cm-task",
};
export const HEADING = /^ATXHeading(\d)$/;
export const isCodeBlock = (name: string) => name === "FencedCode" || name === "CodeBlock";

interface Span {
  from: number;
  to: number;
  name: string;
}

/** `text` as lines of escaped text in spans: no markup of the text's own
 *  gets through. */
export function sourceHtml(text: string): string {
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
      const inline = INLINE[name];
      if (inline && to > from) spans.push({ from, to, name: inline });
      const heading = HEADING.exec(name);
      if (heading) classes[lineAt(from)].push(`cm-h cm-h${heading[1]}`);
      else if (name === "Blockquote") eachLine(from, to, () => "cm-quote");
      else if (isCodeBlock(name)) {
        eachLine(from, to, (first, last) => `cm-fence${first ? " cm-fence-first" : ""}${last ? " cm-fence-last" : ""}`);
      } else if (name === "ListMark" && to > from) {
        const ordered = node.node.parent?.parent?.name === "OrderedList";
        spans.push({ from, to, name: ordered ? "cm-number" : "cm-bullet" });
        const line = lineAt(from);
        const indent = `${from - starts[line]} * 0.28em + 0.3em`;
        const lead = ordered ? `${to - from - 1}ch + ${indent} + 0.3em` : `var(--cm-bullet) + ${indent}`;
        items.set(line, { text: to + 1, lead });
      }
    },
  });
  // The spans come outer first, in the order they begin: a stack closes them.
  const emit = (from: number, to: number) => {
    let html = "";
    let at = from;
    const open: number[] = [];
    const shut = (until: number) => {
      while (open.length > 0 && open[open.length - 1] <= until) {
        const end = open.pop()!;
        html += `${escapeHtml(text.slice(at, end))}</span>`;
        at = end;
      }
    };
    for (const span of spans) {
      if (span.to <= from || span.from >= to) continue;
      const start = Math.max(span.from, from);
      shut(start);
      html += `${escapeHtml(text.slice(at, start))}<span class="${span.name}">`;
      at = start;
      open.push(Math.min(span.to, to));
    }
    shut(to);
    return html + escapeHtml(text.slice(at, to));
  };
  return starts
    .map((start, index) => {
      const end = index + 1 < starts.length ? starts[index + 1] - 1 : text.length;
      const item = items.get(index);
      const name = ["cm-line", ...classes[index]].join(" ");
      if (!item) return `<div class="${name}">${emit(start, end) || "<br>"}</div>`;
      // A list item: its mark in a box of a set width, so that the lines the
      // text wraps onto start under the text.
      const split = Math.min(item.text, end);
      const lead = `<span class="cm-lead">${emit(start, split)}</span>`;
      return `<div class="${name} cm-item" style="--lead: calc(${item.lead})">${lead}${emit(split, end)}</div>`;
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
