// Large replies are parsed as a whole so reference definitions and raw
// HTML retain Markdown semantics. Return *untrusted* HTML in small groups
// for sanitizing and laying out on the main thread, between paints.
import type { Token, Tokens } from "marked";

import { escapeHtml } from "./html";
import { marked, PASSAGE_SIZE, textSlices, tokensFor } from "./markdownSource";

const ROWS = 48;

function sections(text: string) {
  const result: string[] = [];
  let group: Token[] = [];
  let size = 0;
  const flush = () => {
    if (group.length) result.push(marked.parser(group));
    group = [];
    size = 0;
  };
  let html = false;
  for (const token of tokensFor(text)) {
    if (html) {
      group.push(token);
      continue;
    }
    if (token.type === "space" || token.type === "def") continue;
    if (group.length >= ROWS || size + token.raw.length > PASSAGE_SIZE) flush();
    // Keep the remaining source together if a tag can cross blocks.
    html = token.type === "html";
    if (token.type === "list" && token.items.length > ROWS) {
      flush();
      const list = token as Tokens.List;
      for (let i = 0; i < list.items.length; i += ROWS) {
        const start = list.start === "" ? "" : list.start + i;
        result.push(marked.parser([{ ...list, start, items: list.items.slice(i, i + ROWS) }]));
      }
      continue;
    }
    if (token.type === "paragraph" && token.raw.length > PASSAGE_SIZE * 4 && token.tokens?.length === 1 &&
        token.tokens[0].type === "text" && token.tokens[0].text === token.text && !token.text.includes("&")) {
      // A single unformatted line (for example generated data) can occupy
      // millions of pixels. Preserve its text and keep code points intact.
      flush();
      for (const [index, part] of textSlices(token.text).entries()) {
        const start = index ? '<p data-continued="true">' : "<p>";
        result.push(start + escapeHtml(part) + "</p>");
      }
      continue;
    }
    group.push(token);
    size += token.raw.length;
  }
  flush();
  return result;
}

self.onmessage = ({ data }: MessageEvent<string>) => self.postMessage(sections(data));
