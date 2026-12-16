// Agent prose is Markdown from an untrusted source. It is parsed and
// sanitized first. Only then do the parts that need more than Markdown go in:
// math, diagrams, highlighted code and images from the agent's machine. They
// are built here from escaped text by libraries that produce markup, so they
// are safe to add after the sanitizer and would not survive it.

import DOMPurify from "dompurify";
import { Marked, type Token, type TokenizerAndRendererExtension, type Tokens } from "marked";
import { createSignal } from "solid-js";

import { t } from "../strings";
import { iconSvg } from "./icons";
import { webAddress } from "./web";
import { fenceType, fileSvg } from "./filetypes";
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
  | { kind: "drawing"; svg: string; source: string; pin: boolean };

// ------------------------------------------------------------ libraries ----

type Katex = typeof import("katex").default;
type Hljs = typeof import("highlight.js").default;
type Mermaid = typeof import("mermaid").default;

/** A library that is fetched on first use. */
function lazy<T>(fetch: () => Promise<T>): { get(): T | undefined; load(): Promise<T> } {
  const [ready, setReady] = createSignal(false);
  let loaded: T | undefined;
  let loading: Promise<T> | undefined;
  return {
    get() {
      if (!ready() && !loading) this.load().catch(() => {});
      return loaded;
    },
    load() {
      loading ??= fetch().then((library) => {
        loaded = library;
        setReady(true);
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
const DIAGRAM_LIMIT = 50_000;
const mermaid = lazy<Mermaid>(async () => {
  const library = (await import("mermaid")).default;
  library.initialize({
    startOnLoad: false,
    maxTextSize: DIAGRAM_LIMIT,
    suppressErrorRendering: true,
    securityLevel: "strict",
    // The SVG shares the document with the app. A diagram must never
    // supply a stylesheet or change the sanitizer and text metrics.
    secure: [
      ...library.mermaidAPI.defaultConfig.secure ?? [],
      "theme", "themeCSS", "themeVariables", "fontFamily", "altFontFamily", "fontSize",
      "dompurifyConfig", "htmlLabels", "look", "layout",
    ],
    theme: "base",
    look: "classic",
    layout: "dagre",
    flowchart: { curve: "basis", minNodeWidth: 0, nodeSpacing: 32, rankSpacing: 42, padding: 12 },
    themeVariables: {
      fontFamily: "var(--sans)", fontSize: "14px", textColor: "#292c3e",
      primaryColor: "#f0f1fa", primaryBorderColor: "#707aa3", primaryTextColor: "#292c3e",
      secondaryColor: "#e4f2ee", secondaryBorderColor: "#59877f", secondaryTextColor: "#254943",
      tertiaryColor: "#fbf0e6", tertiaryBorderColor: "#bd7954", tertiaryTextColor: "#683f32",
      lineColor: "#b05a3c", edgeLabelBackground: "#fcfaf6", clusterBkg: "#f9f8f4", clusterBorder: "#ccc9d3",
      actorBkg: "#eff0f8", actorBorder: "#757d9d", actorLineColor: "#969fba", signalColor: "#93513a",
      noteBkgColor: "#fbf0e6", noteBorderColor: "#cf8c69", noteTextColor: "#61382a",
    },
    // Labels are measured outside the Markdown host. Wrap long identifiers
    // before Mermaid calculates the size of the foreignObject.
    themeCSS: `
      foreignObject { overflow: visible; overflow-wrap: anywhere; word-break: normal; }
      .flowchart-link { stroke-width: 1.7px; stroke-linecap: round; }
      .node > rect, .cluster > rect, rect.actor, rect.note { rx: 8px; ry: 8px; }
      .node > polygon { fill: #fbf0e6; stroke: #bc7958; }
      .node > circle { fill: #e4f2ee; stroke: #59877f; }
    `,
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

/** Walk the same tokens as the renderer. In particular, fenced examples
 * are inert and brackets, escaped characters and reference definitions
 * follow Markdown syntax. The caller keeps the result for unchanged rows. */
export function handovers(text: string) {
  const links: { path: string; label: string; image: boolean }[] = [];
  const drawings: { source: string; title: string }[] = [];
  if (!text.includes("](") && !text.includes("]:") && !/mermaid/i.test(text)) return { links, drawings };
  let heading = "";
  try {
    marked.walkTokens(marked.lexer(text), (token) => {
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
  const clean = DOMPurify.sanitize(parsed, {
    USE_PROFILES: { html: true }, FORBID_TAGS: FORBIDDEN, FORBID_ATTR: ["style", "class", "id", "background"],
  });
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
    // Reuse only sanitized placeholders. Never share file URLs or a
    // machine's image state across messages, runs or sessions.
    const cached = options.final && prose.get(text);
    if (cached) {
      kept.clear();
      return cached.map((block) => block.open ? fill(block.clean, options) : block.clean);
    }
    const tokens = marked.lexer(text);
    // A complete long reply can have hundreds of plain paragraphs. Parse
    // them together on first mount. Streamed, interactive and embedded
    // content keeps independent blocks for updates and selection.
    if (options.final && !kept.size && tokens.length > 40 && !/[<`$!\\~]/.test(text)) {
      const block = parseBlock(tokens);
      if (!block.open) {
        prose.set(text, [block]);
        return [block.clean];
      }
    }
    const linked = Object.keys(tokens.links).length > 0;
    const seen = new Map<string, Block>();
    const blocks: Block[] = [];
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
      if (!linked && !options.final) seen.set(raw, block);
      blocks.push(block);
    }
    kept = seen;
    if (options.final) prose.set(text, blocks);
    return blocks.map((block) => block.open ? fill(block.clean, options) : block.clean);
  };
}

// ------------------------------------------------------------- the parts ----

/** Bound both the number of tiny entries and the size of large renderings. */
function remember<T>(limit: number, length: (value: T) => number, budget = 4 << 20) {
  const kept = new Map<string, { value: T; size: number }>();
  let total = 0;
  const remove = (key: string) => {
    const entry = kept.get(key);
    if (entry && kept.delete(key)) total -= entry.size;
  };
  return {
    get(key: string) {
      const entry = kept.get(key);
      if (entry) {
        kept.delete(key);
        kept.set(key, entry);
        return entry.value;
      }
    },
    set(key: string, value: T) {
      const size = 64 + key.length + length(value);
      remove(key);
      if (size > budget) return;
      while (total + size > budget || kept.size >= limit) remove(kept.keys().next().value!);
      kept.set(key, { value, size });
      total += size;
    },
    clear() { kept.clear(); total = 0; },
  };
}

const prose = remember<Block[]>(512, (blocks) => blocks.reduce((n, block) => n + block.clean.length + 40, 0));
const mathHtml = remember<string>(2000, (html) => html.length, 1 << 20);
const codeHtml = remember<string>(500, (html) => html.length);
const diagrams = remember<string>(200, (svg) => svg.length, 8 << 20);
let diagramCount = 0;
let generation = 0;

export function clearRenderings() {
  prose.clear();
  codeHtml.clear();
  mathHtml.clear();
  diagrams.clear();
  generation++;
}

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
  const library = hljs.get();
  const language = fenceType(named)?.language || named;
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
  const type = fenceType(language);
  const mark = type ? fileSvg(type) : "";
  const label = `<span>${mark}${escapeHtml(language)}${note && ` · ${note}`}</span>`;
  const copy = `<button type="button" data-copy="true">${t.item.copy}</button>`;
  const head = `<div class="codeblock-head">${label}${copy}</div>`;
  return `<div class="codeblock">${head}<pre><code>${highlightCode(source, language)}</code></pre></div>`;
}

// Mermaid sanitizes the SVG in strict mode. Also remove link targets so
// middle click and keyboard activation stay local in every preview.
function staticDiagram(svg: string): string {
  if (!/<a[\s>]/i.test(svg)) return svg;
  const template = document.createElement("template");
  template.innerHTML = svg;
  for (const link of template.content.querySelectorAll("a")) {
    link.removeAttribute("href");
    link.removeAttribute("xlink:href");
    link.removeAttribute("tabindex");
  }
  return template.innerHTML;
}

function diagramButton(icon: "copy" | "expand" | "pin", label: string) {
  return `<button type="button" data-action="${icon}" aria-label="${label}" title="${label}">` +
    `${iconSvg(icon)}</button>`;
}

function diagram(source: string, final: boolean): string {
  if (!final) return codeBlock(source, "mermaid");
  if (source.length > DIAGRAM_LIMIT) return codeBlock(source, "mermaid", t.item.diagramFailed);
  return `<div class="diagram-pending">${codeBlock(source, "mermaid", t.item.diagramDrawing)}</div>`;
}

// Mermaid measures in the page. Draw one visible block at a time without
// invalidating any other mounted prose, even after its SVG leaves the cache.
let drawing: Promise<void> = Promise.resolve();

export function renderDiagram(source: string, visible: () => boolean) {
  const version = generation;
  if (source.length > DIAGRAM_LIMIT) return Promise.resolve("");
  const task = drawing.then(async () => {
    if (!visible() || generation !== version) return;
    const cached = diagrams.get(source);
    if (cached !== undefined) return cached;
    let svg = "";
    try {
      const library = await mermaid.load();
      if (!visible() || generation !== version) return;
      const result = await library.render(`weft-diagram-${++diagramCount}`, source);
      if (result.svg.length <= 4 << 20) svg = staticDiagram(result.svg);
    } catch { /* Keep the original source available. */ }
    if (generation === version) {
      diagrams.set(source, svg);
      return svg;
    }
  });
  // Keep neither the last SVG nor a rejection on the serial queue.
  drawing = task.then(() => {}, () => {});
  return task;
}

export async function drawDiagram(node: HTMLElement, visible: () => boolean): Promise<void> {
  const current = () => visible() && node.isConnected && node.classList.contains("diagram-pending");
  const source = node.querySelector("pre")?.textContent ?? "";
  const svg = await renderDiagram(source, current);
  if (svg === undefined || !current()) return;
  if (!svg) {
    node.className = "";
    node.innerHTML = codeBlock(source, "mermaid", t.item.diagramFailed);
    return;
  }
  node.className = "diagram";
  node.dataset.source = source;
  node.innerHTML = `<div class="diagram-tools">${diagramButton("copy", t.zoom.copy)}` +
    `${diagramButton("expand", t.zoom.expand)}${diagramButton("pin", t.zoom.float)}</div>${svg}`;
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
  const diagram = target.closest<HTMLElement>(".diagram");
  if (diagram) {
    // Diagram labels remain selectable. Do not navigate links from SVG.
    event.preventDefault();
    const action = target.closest<HTMLElement>(".diagram-tools button")?.dataset.action;
    if (action === "copy") return { kind: "copy", text: diagram.dataset.source ?? "" };
    if (!action && !event.ctrlKey && !event.metaKey) return null;
    const drawing = diagram.querySelector(":scope > svg");
    return drawing
      ? { kind: "drawing", svg: drawing.outerHTML, source: diagram.dataset.source ?? "", pin: action === "pin" }
      : null;
  }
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
  return webAddress(href) ? { kind: "link", href } : null;
}
