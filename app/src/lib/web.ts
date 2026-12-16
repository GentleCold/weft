// The only schemes that can leave the app. A URL in a message, a CLI
// terminal or a draft is always inert until the reader activates it.
import { inTauri } from "./device";

export function webAddress(value: string): boolean {
  if (!/^https?:\/\//i.test(value) || /[\s\p{Cc}\p{Cf}\\]/u.test(value)) return false;
  try {
    const url = new URL(value);
    return !url.username && !url.password && !!url.hostname;
  } catch {
    return false;
  }
}

export function* webLinks(text: string) {
  for (const match of text.matchAll(/https?:\/\/[^\s<>"'`，。！？；、【】「」]+/giu)) {
    let href = match[0].replace(/[.,;!?:\]}>）]+$/, "");
    if (href.endsWith(")")) {
      let excess = href.split(")").length - href.split("(").length;
      while (href.endsWith(")") && excess-- > 0) href = href.slice(0, -1);
    }
    if (webAddress(href)) yield { href, from: match.index, to: match.index + href.length };
  }
}

export function openExternal(href: string): void {
  if (!webAddress(href)) return;
  if (inTauri) {
    import("@tauri-apps/plugin-opener").then(({ openUrl }) => openUrl(href)).catch(() => {});
  } else {
    window.open(href, "_blank", "noopener,noreferrer");
  }
}
