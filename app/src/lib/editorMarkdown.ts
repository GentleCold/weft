import { markdownLanguage } from "@codemirror/lang-markdown";
import { Language } from "@codemirror/language";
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
