// Agent prose is Markdown from an untrusted source: parse it, then sanitize
// the HTML before it reaches the page.

import DOMPurify from "dompurify";
import { marked } from "marked";

import { inTauri } from "./socket";

marked.setOptions({ gfm: true, breaks: false });

// Remote images would let a page the agent quoted track the reader, and none
// of these tags belongs in a chat message.
const FORBIDDEN = ["img", "picture", "video", "audio", "iframe", "form", "input", "button", "style"];

export function renderMarkdown(text: string): string {
  const html = marked.parse(text, { async: false });
  return DOMPurify.sanitize(html, { FORBID_TAGS: FORBIDDEN, FORBID_ATTR: ["style", "class", "id"] });
}

/** Click handler for rendered Markdown: links open outside the app. */
export function openLink(event: MouseEvent): void {
  const anchor = (event.target as Element).closest("a[href]");
  if (!anchor) return;
  event.preventDefault();
  const href = anchor.getAttribute("href") ?? "";
  if (!/^https?:\/\//i.test(href)) return;
  if (inTauri) {
    import("@tauri-apps/plugin-opener").then(({ openUrl }) => openUrl(href)).catch(() => {});
  } else {
    window.open(href, "_blank", "noopener");
  }
}
