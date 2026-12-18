// Shared tokenization for messages, files, handovers and the long-reply
// worker. Parser output is untrusted until sanitized in markdown.ts.

import { Marked, type TokenizerAndRendererExtension, type Tokens } from "marked";

import { t } from "../strings";
import { escapeHtml } from "./html";
import { isImagePath, localPath } from "./paths";

interface MathToken extends Tokens.Generic {
  tex: string;
  display: boolean;
}

/** A math span. It leaves the parser as a placeholder that holds the TeX. */
function mathExtension(
  name: string,
  level: "block" | "inline",
  pattern: RegExp,
  display: boolean,
): TokenizerAndRendererExtension {
  return {
    name,
    level,
    // Where a paragraph or a run of text has to stop so that the tokenizer
    // gets its turn. A block may only begin on a line of its own: stopping
    // a paragraph at every dollar would cut inline math in two.
    start: (source) => source.match(level === "block" ? /\n(?:\$\$|\\\[)/ : /\$|\\\(/)?.index,
    tokenizer(source): MathToken | undefined {
      const match = pattern.exec(source);
      if (match) return { type: name, raw: match[0], tex: match[1].trim(), display };
    },
    renderer: (token) => {
      const { tex, display } = token as MathToken;
      const tag = display ? "div" : "span";
      return `<${tag} data-math="${display ? "block" : "inline"}">${escapeHtml(tex)}</${tag}>`;
    },
  };
}

// An agent often offers a screenshot as a labelled file link. Keep
// network shares, protocol-relative URLs and line references out of previews.
function preview(path: string, label: string, link: boolean) {
  if (/^[\\/]{2}/.test(path)) return;
  const kind = link ? "thumbnail" : "image";
  return `<span data-file="${kind}" data-path="${escapeHtml(path)}">${escapeHtml(label)}</span>`;
}

export const marked = new Marked({ gfm: true, breaks: false });
marked.use({
  extensions: [
    mathExtension("mathBlock", "block", /^\$\$([\s\S]+?)\$\$(?:\n|$)/, true),
    mathExtension("mathBracket", "block", /^\\\[([\s\S]+?)\\\](?:\n|$)/, true),
    mathExtension("mathDisplay", "inline", /^\$\$([^\n]+?)\$\$/, true),
    mathExtension("mathParen", "inline", /^\\\((.+?)\\\)/, false),
    // No space inside the dollars and no digit after them, so that prices
    // in a sentence stay prices.
    mathExtension("mathInline", "inline", /^\$(?!\s)((?:\\.|[^\\$\n])+?)(?<!\s)\$(?!\d)/, false),
  ],
  renderer: {
    // A box the stylesheet draws: the sanitizer lets no input through.
    checkbox({ checked }: Tokens.Checkbox): string {
      const label = checked ? t.common.taskDone : t.common.taskOpen;
      return `<span data-task="${checked ? "done" : "open"}" role="img" aria-label="${escapeHtml(label)}"></span>`;
    },
    code({ text, lang }: Tokens.Code): string {
      const language = (lang ?? "").trim().split(/\s+/)[0].toLowerCase();
      const attribute = language === "mermaid" ? 'data-mermaid="true"' : `data-lang="${escapeHtml(language)}"`;
      return `<pre ${attribute}><code>${escapeHtml(text)}</code></pre>\n`;
    },
    image({ href, text }: Tokens.Image): string {
      const path = localPath(href);
      // A remote image would let a page the agent quoted track the reader:
      // it becomes a link.
      return (path && preview(path, text, false)) ||
        `<a href="${escapeHtml(href)}">${escapeHtml(text || href)}</a>`;
    },
    link({ href, tokens, text }: Tokens.Link): string | false {
      const path = localPath(href);
      if (!path) return false;
      if (isImagePath(path) && !tokens.some((token) => token.type === "image")) {
        const thumbnail = preview(path, text, true);
        if (thumbnail) return thumbnail;
      }
      return `<a data-file="link" data-path="${escapeHtml(path)}" href="#">${this.parser.parseInline(tokens)}</a>`;
    },
  },
});

// Marked asks each extension to find its next possible start in the
// remaining source. Over many paragraphs those suffix scans add up.
// Skip math tokenization entirely when no delimiter can occur. The same
// renderer still handles images, links, code and task lists.
const basic = new Marked({ gfm: true, breaks: false });
export const tokensFor = (text: string) => /[$\\]/.test(text) ? marked.lexer(text) : basic.lexer(text);

export const PASSAGE_SIZE = 24 << 10;

/** Split long plain text near whitespace, preserving every code point. */
export function textSlices(text: string): string[] {
  const parts = [];
  for (let from = 0; from < text.length;) {
    let end = Math.min(from + PASSAGE_SIZE, text.length);
    if (end < text.length) {
      const gap = text.slice(end - 128, end).search(/\s/);
      if (gap >= 0) end += gap - 127;
      else if (/[\uDC00-\uDFFF]/.test(text[end])) end++;
    }
    parts.push(text.slice(from, end));
    from = end;
  }
  return parts;
}

/** Walk the same tokens as the renderer. In particular, fenced examples
 * are inert and brackets, escaped characters and reference definitions
 * follow Markdown syntax. The caller keeps the result for unchanged rows. */
export function handovers(text: string) {
  const links: { path: string; label: string; image: boolean }[] = [];
  const drawings: { source: string; title: string }[] = [];
  if (!text.includes("](") && !text.includes("]:") && !/mermaid|<file:\/\//i.test(text)) return { links, drawings };
  let heading = "";
  try {
    marked.walkTokens(tokensFor(text), (token) => {
      if (token.type === "heading") heading = token.text;
      if (token.type === "code" && /^mermaid(?:\s|$)/i.test(token.lang?.trim() ?? "") && token.text.trim()) {
        const title = token.text.match(/^[ \t]*(?:accTitle|title):[ \t]*(.+)$/mi)?.[1] ?? heading;
        drawings.push({ source: token.text, title: title.trim().slice(0, 120) });
      }
      if (token.type !== "link" && token.type !== "image") return;
      const path = localPath(token.href);
      if (path) links.push({ path, label: token.text, image: token.type === "image" });
    });
  } catch { /* A malformed reply must not break the file panel. */ }
  return { links, drawings };
}
