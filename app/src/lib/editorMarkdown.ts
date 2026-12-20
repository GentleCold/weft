import { markdownLanguage } from "@codemirror/lang-markdown";
import { Language, syntaxTree } from "@codemirror/language";
import type { EditorState, StateCommand } from "@codemirror/state";
import type { InlineContext, MarkdownParser } from "@lezer/markdown";

// Lezer reparses a whole paragraph on each edit, even across soft line breaks.
// Skip long plain spans, including Unicode. Stop before any CommonMark
// or GFM inline opener, link end, hard break, emoji or autolink. Email
// links can start well before the @, so leave those paragraphs to Lezer.
const marker = /[\\&`<*_\[\]~^:]|!\[|  |www\.|https?:/g;
const email = new WeakSet<InlineContext>();
const parser = (markdownLanguage.parser as MarkdownParser).configure({
  parseInline: [{
    name: "PlainText",
    before: "Escape",
    parse(context, _next, pos) {
      const { text, offset } = context;
      if (text.length < 1024) return -1;
      if (pos === offset && text.includes("@")) email.add(context);
      if (email.has(context)) return -1;
      marker.lastIndex = pos - offset;
      const match = marker.exec(text);
      if (!match) return context.end;
      const end = offset + match.index;
      return end > pos ? end : -1;
    },
  }],
});

export const editorMarkdown = new Language(markdownLanguage.data, parser, [], markdownLanguage.name);

/** Only complete a top-level fence. A list or quote also owns the indentation
 * and markers on its continuation lines. */
export function draftFence(state: EditorState) {
  const { head, empty } = state.selection.main;
  if (!empty || state.selection.ranges.length !== 1) return;
  const tree = syntaxTree(state);
  const block = tree.topNode.childBefore(head);
  if (block?.name !== "FencedCode" || head > block.to || block.firstChild?.name !== "CodeMark") return;
  const closed = block.lastChild?.name === "CodeMark" && block.lastChild.from !== block.from;
  if (!closed && block.to !== state.doc.length) return;
  return { opening: block.firstChild, end: block.to, closed };
}

function delimiter(state: EditorState, fence: NonNullable<ReturnType<typeof draftFence>>) {
  const { from, to } = fence.opening;
  return state.sliceDoc(state.doc.lineAt(from).from, to);
}

export const pairFence: StateCommand = ({ state, dispatch }) => {
  const { doc } = state;
  if (state.selection.main.head !== doc.length) return false;
  const fence = draftFence(state);
  if (!fence || fence.closed || fence.opening.from < doc.lineAt(doc.length).from) return false;
  dispatch(state.update({
    changes: { from: doc.length, insert: "\n\n" + delimiter(state, fence) },
    selection: { anchor: doc.length + 1 }, userEvent: "input", scrollIntoView: true,
  }));
  return true;
};

export const leaveFence: StateCommand = ({ state, dispatch }) => {
  const fence = draftFence(state);
  if (!fence) return false;
  const line = state.doc.lineAt(fence.end);
  const nextBlank = line.number < state.doc.lines && state.doc.line(line.number + 1).length === 0;
  const close = fence.closed ? "" : (line.length ? "\n" : "") + delimiter(state, fence);
  const insert = nextBlank ? "" : close + "\n";
  dispatch(state.update({
    changes: { from: line.to, insert }, selection: { anchor: line.to + close.length + 1 },
    userEvent: "input", scrollIntoView: true,
  }));
  return true;
};
