// Agent prose is Markdown from an untrusted source. It is parsed and
// sanitized first. Only then do the parts that need more than Markdown go in:
// math, diagrams, highlighted code and images from the agent's machine. They
// are built here from escaped text by libraries that produce markup, so they
// are safe to add after the sanitizer and would not survive it.

import DOMPurify from "dompurify";
import { Marked, type Token, type TokenizerAndRendererExtension, type Tokens } from "marked";
import { createSignal } from "solid-js";

import { t } from "../strings";
import { inTauri } from "./device";
import { fenceLanguage } from "./filetypes";
import { escapeHtml } from "./format";
import { baseName, localPath } from "./paths";

/** How far an image on the agent's machine has come. */
export type ImageState =
  | { status: "loading" }
  | { status: "ready"; url: string | null }
  | { status: "failed"; reason: string };

export interface RenderOptions {
  /** False while the text is still streaming: diagrams wait for the end. */
  final: boolean;
  /** Looks up an image on the agent's machine by the path the agent gave. */
  image: (path: string) => ImageState;
}

/** What a click inside rendered Markdown asks for. */
export type ProseAction =
  | { kind: "copy"; text: string }
  | { kind: "file"; path: string }
  | { kind: "link"; href: string }
  /** A closer look at a picture or a diagram. */
  | { kind: "image"; path: string; label: string }
  | { kind: "drawing"; svg: string };

const [revision, setRevision] = createSignal(0);
const bump = () => setRevision((count) => count + 1);

// ------------------------------------------------------------ libraries ----

type Katex = typeof import("katex").default;
type Hljs = typeof import("highlight.js").default;
type Mermaid = typeof import("mermaid").default;

/** A library that is fetched on first use. */
function lazy<T>(fetch: () => Promise<T>): { get(): T | undefined; load(): Promise<T> } {
  let loaded: T | undefined;
  let loading: Promise<T> | undefined;
  return {
    get() {
      if (!loaded && !loading) this.load().catch(() => {});
      return loaded;
    },
    load() {
      loading ??= fetch().then((library) => {
        loaded = library;
        bump();
        return library;
      });
      return loading;
    },
  };
}

const katex = lazy<Katex>(async () => {
  const [library] = await Promise.all([import("katex"), import("katex/dist/katex.min.css")]);
  return library.default;
});
/** Languages beyond highlight.js's common set that turn up in a repository. */
const MORE_LANGUAGES = {
  cmake: () => import("highlight.js/lib/languages/cmake"),
  clojure: () => import("highlight.js/lib/languages/clojure"),
  dart: () => import("highlight.js/lib/languages/dart"),
  dockerfile: () => import("highlight.js/lib/languages/dockerfile"),
  elixir: () => import("highlight.js/lib/languages/elixir"),
  erlang: () => import("highlight.js/lib/languages/erlang"),
  groovy: () => import("highlight.js/lib/languages/groovy"),
  haskell: () => import("highlight.js/lib/languages/haskell"),
  julia: () => import("highlight.js/lib/languages/julia"),
  latex: () => import("highlight.js/lib/languages/latex"),
  nginx: () => import("highlight.js/lib/languages/nginx"),
  nix: () => import("highlight.js/lib/languages/nix"),
  ocaml: () => import("highlight.js/lib/languages/ocaml"),
  powershell: () => import("highlight.js/lib/languages/powershell"),
  properties: () => import("highlight.js/lib/languages/properties"),
  protobuf: () => import("highlight.js/lib/languages/protobuf"),
  scala: () => import("highlight.js/lib/languages/scala"),
};
const hljs = lazy<Hljs>(async () => {
  const names = Object.keys(MORE_LANGUAGES) as (keyof typeof MORE_LANGUAGES)[];
  const [library, ...more] = await Promise.all([
    import("highlight.js/lib/common"),
    ...names.map((name) => MORE_LANGUAGES[name]()),
  ]);
  names.forEach((name, at) => library.default.registerLanguage(name, more[at].default));
  return library.default;
});
const mermaid = lazy<Mermaid>(async () => {
  const library = (await import("mermaid")).default;
  // Mermaid's forest theme as its older versions drew it: flat boxes that
  // fit their text, dark outlines, and thick edges that bend smoothly. In
  // the app's typeface.
  library.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    theme: "forest",
    look: "classic",
    layout: "dagre",
    flowchart: { look: "classic", curve: "basis", minNodeWidth: 0 },
    themeVariables: { fontFamily: "inherit", fontSize: "14px" },
    themeCSS: ".flowchart-link { stroke-width: 2px; }",
  });
  return library;
});

// --------------------------------------------------------------- parsing ----

/** Undoes `escapeHtml` and what the sanitizer's serializer escapes. */
const unescapeHtml = (text: string) =>
  text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");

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

const marked = new Marked({ gfm: true, breaks: false });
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
      return `<span data-task="${checked ? "done" : "open"}"></span>`;
    },
    code({ text, lang }: Tokens.Code): string {
      const language = (lang ?? "").trim().split(/\s+/)[0].toLowerCase();
      const attribute = language === "mermaid" ? 'data-mermaid="true"' : `data-lang="${escapeHtml(language)}"`;
      return `<pre ${attribute}><code>${escapeHtml(text)}</code></pre>\n`;
    },
    image({ href, text }: Tokens.Image): string {
      const path = localPath(href);
      const label = escapeHtml(text);
      // A remote image would let a page the agent quoted track the reader:
      // it becomes a link.
      if (!path) return `<a href="${escapeHtml(href)}">${label || escapeHtml(href)}</a>`;
      return `<span data-file="image" data-path="${escapeHtml(path)}">${label}</span>`;
    },
    link({ href, tokens }: Tokens.Link): string | false {
      const path = localPath(href);
      if (!path) return false;
      return `<a data-file="link" data-path="${escapeHtml(path)}" href="#">${this.parser.parseInline(tokens)}</a>`;
    },
  },
});

// None of these belongs in a chat message. Images come back in after the
// sanitizer, for files on the agent's machine only.
const FORBIDDEN = ["img", "picture", "video", "audio", "iframe", "form", "input", "button", "style"];

/** A Markdown file as prose to render: the settings block a file may open
 *  with (a skill's name and description, a rule's paths) is not Markdown, so
 *  it is set as YAML. */
export function fileProse(text: string): string {
  const block = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(\r?\n|$)/.exec(text);
  return block ? `\`\`\`yaml\n${block[1]}\n\`\`\`\n\n${text.slice(block[0].length)}` : text;
}

interface Block {
  clean: string;
  open: boolean;
}

function parseBlock(tokens: Token[]): Block {
  const parsed = marked.parser(tokens);
  const clean = DOMPurify.sanitize(parsed, { FORBID_TAGS: FORBIDDEN, FORBID_ATTR: ["style", "class", "id"] });
  return { clean, open: / data-(?:mermaid|lang|math)=| data-file="image"/.test(clean) };
}

function fill(clean: string, options: RenderOptions): string {
  return clean
    .replace(/<pre data-mermaid="true"><code>([\s\S]*?)<\/code><\/pre>/g, (_, source: string) =>
      diagram(unescapeHtml(source), options.final),
    )
    .replace(/<pre data-lang="([^"]*)"><code>([\s\S]*?)<\/code><\/pre>/g, (_, language: string, source: string) =>
      codeBlock(unescapeHtml(source), language),
    )
    .replace(/<(span|div) data-math="(inline|block)">([\s\S]*?)<\/\1>/g, (_, _tag, mode: string, tex: string) =>
      math(unescapeHtml(tex), mode === "block"),
    )
    .replace(/<span data-file="image" data-path="([^"]*)">([\s\S]*?)<\/span>/g, (_, path: string, label: string) =>
      image(path, label, options),
    );
}

export function blockRenderer(): (text: string, options: RenderOptions) => string[] {
  let kept = new Map<string, Block>();
  return (text, options) => {
    revision();
    const tokens = marked.lexer(text);
    const linked = Object.keys(tokens.links).length > 0;
    const seen = new Map<string, Block>();
    const blocks: string[] = [];
    for (let at = 0; at < tokens.length; at++) {
      const first = tokens[at];
      if (first.type === "space" || first.type === "def") continue;
      const group = [first];
      if (first.type === "html") {
        for (let next = at + 1; next < tokens.length; next++) group.push(tokens[next]);
        at = tokens.length;
      }
      while (first.type === "text" && tokens[at + 1]?.type === "text") group.push(tokens[++at]);
      const raw = group.length === 1 ? first.raw : group.map((token) => token.raw).join("");
      const block = (!linked && kept.get(raw)) || parseBlock(group);
      if (!linked) seen.set(raw, block);
      blocks.push(block.open ? fill(block.clean, options) : block.clean);
    }
    kept = seen;
    return blocks;
  };
}

// ------------------------------------------------------------- the parts ----

/** Results by source text, so streaming does not redo finished work. */
function remember<T>(limit: number): { get(key: string): T | undefined; set(key: string, value: T): void } {
  const kept = new Map<string, T>();
  return {
    get: (key) => kept.get(key),
    set(key, value) {
      if (kept.size >= limit) kept.clear();
      kept.set(key, value);
    },
  };
}

const mathHtml = remember<string>(2000);
const codeHtml = remember<string>(500);
const diagrams = remember<{ svg: string } | { problem: string } | "drawing">(200);
let diagramCount = 0;

function math(tex: string, display: boolean): string {
  const library = katex.get();
  if (!library) return `<code>${escapeHtml(tex)}</code>`;
  const key = `${display ? "b" : "i"}${tex}`;
  let html = mathHtml.get(key);
  if (html === undefined) {
    html = library.renderToString(tex, { displayMode: display, throwOnError: false, output: "html", strict: "ignore" });
    if (display) html = `<div class="math-block">${html}</div>`;
    mathHtml.set(key, html);
  }
  return html;
}

/** Source code as highlighted HTML; plain when the language is unknown or
 *  the highlighter has not arrived yet. `named` is a language's name, or
 *  the extension of a file in it. */
export function highlightCode(source: string, named: string): string {
  revision();
  const library = hljs.get();
  const language = fenceLanguage(named);
  if (!library || !library.getLanguage(language)) return escapeHtml(source);
  const key = `${language}\n${source}`;
  let html = codeHtml.get(key);
  if (html === undefined) {
    html = library.highlight(source, { language, ignoreIllegals: true }).value;
    codeHtml.set(key, html);
  }
  return html;
}

function codeBlock(source: string, language: string, note = ""): string {
  const label = `<span>${escapeHtml(language)}${note && ` · ${note}`}</span>`;
  const copy = `<button type="button" data-copy="true">${t.item.copy}</button>`;
  const head = `<div class="codeblock-head">${label}${copy}</div>`;
  return `<div class="codeblock">${head}<pre><code>${highlightCode(source, language)}</code></pre></div>`;
}

function diagram(source: string, final: boolean): string {
  const known = diagrams.get(source);
  if (known && known !== "drawing") {
    return "svg" in known
      ? `<div class="diagram">${known.svg}</div>`
      : codeBlock(source, "mermaid", t.item.diagramFailed);
  }
  if (final && !known) {
    diagrams.set(source, "drawing");
    draw(source);
  }
  return codeBlock(source, "mermaid", final ? t.item.diagramDrawing : "");
}

/** One diagram at a time: mermaid measures in the page while it draws. */
let drawing: Promise<void> = Promise.resolve();

function draw(source: string): void {
  drawing = drawing.then(async () => {
    try {
      const library = await mermaid.load();
      const { svg } = await library.render(`weft-diagram-${++diagramCount}`, source);
      diagrams.set(source, { svg });
    } catch (error) {
      diagrams.set(source, { problem: String(error) });
    }
    bump();
  });
}

function image(encodedPath: string, label: string, options: RenderOptions): string {
  const path = unescapeHtml(encodedPath);
  const state = options.image(path);
  const attribute = escapeHtml(path);
  const name = escapeHtml(unescapeHtml(label) || baseName(path));
  if (state.status === "ready" && state.url) {
    return `<img class="shot" src="${escapeHtml(state.url)}" alt="${name}" title="${attribute}" data-open="${attribute}">`;
  }
  const note =
    state.status === "loading"
      ? t.item.imageLoading
      : state.status === "failed"
        ? escapeHtml(state.reason)
        : t.item.tooLarge;
  return `<a class="shot-note" data-file="link" data-path="${attribute}" href="#">${name} · ${note}</a>`;
}

// ---------------------------------------------------------------- clicks ----

/** What a click inside rendered Markdown means, if anything. */
export function proseAction(event: MouseEvent): ProseAction | null {
  const target = event.target as Element;
  const copy = target.closest("[data-copy]");
  if (copy) {
    const code = copy.closest(".codeblock")?.querySelector("pre");
    return code ? { kind: "copy", text: code.textContent ?? "" } : null;
  }
  const shot = target.closest("img.shot");
  if (shot instanceof HTMLImageElement && shot.dataset.open) {
    event.preventDefault();
    return { kind: "image", path: shot.dataset.open, label: shot.alt };
  }
  const drawing = target.closest(".diagram")?.querySelector("svg");
  if (drawing) return { kind: "drawing", svg: drawing.outerHTML };
  const file = target.closest("[data-open], [data-file]");
  if (file) {
    event.preventDefault();
    const path = file.getAttribute("data-open") ?? file.getAttribute("data-path");
    return path ? { kind: "file", path } : null;
  }
  const anchor = target.closest("a[href]");
  if (!anchor) return null;
  event.preventDefault();
  const href = anchor.getAttribute("href") ?? "";
  return /^https?:\/\//i.test(href) ? { kind: "link", href } : null;
}

/** Opens a web address outside the app. */
export function openExternal(href: string): void {
  if (inTauri) {
    import("@tauri-apps/plugin-opener").then(({ openUrl }) => openUrl(href)).catch(() => {});
  } else {
    window.open(href, "_blank", "noopener");
  }
}
