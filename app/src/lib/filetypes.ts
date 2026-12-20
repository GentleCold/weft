// What a file is, by its name: the mark and colour it is listed with, and
// the language its text is highlighted as.

import { fileGlyphSvg, type FileGlyph } from "./icons";
import { baseName, extension } from "./paths";

/** The colour of a mark: a name the stylesheet turns into ink of that hue. */
export type FileTone =
  | "blue"
  | "sky"
  | "teal"
  | "green"
  | "amber"
  | "orange"
  | "red"
  | "pink"
  | "violet"
  | "grey";

export interface FileType {
  mark: FileGlyph;
  tone: FileTone;
  /** A language highlight.js knows; empty for plain text. */
  language: string;
}

const glyph = (mark: FileGlyph, tone: FileTone, language = ""): FileType => ({ mark, tone, language });

const PLAIN = glyph("page", "grey");
const CONFIG = glyph("gear", "grey", "ini");
const SHELL = glyph("terminal", "green", "bash");
const PICTURE = glyph("image", "teal");
const ARCHIVE = glyph("box", "amber");
const SOUND = glyph("music", "pink");
const VIDEO = glyph("movie", "violet");
const FONT = glyph("font", "teal");
const BINARY = glyph("binary", "grey");
const ENV = glyph("env", "green", "ini");
const DIAGRAM = glyph("diagram", "violet");
const GIT = glyph("git", "orange");
const HTML = glyph("html", "orange", "xml");
const README = glyph("readme", "blue", "markdown");
const INSTRUCTIONS = glyph("instructions", "violet", "markdown");

const BY_EXTENSION: Record<string, FileType> = {
  ts: glyph("typed", "blue", "typescript"),
  mts: glyph("typed", "blue", "typescript"),
  cts: glyph("typed", "blue", "typescript"),
  tsx: glyph("component", "blue", "typescript"),
  js: glyph("script", "amber", "javascript"),
  mjs: glyph("script", "amber", "javascript"),
  cjs: glyph("script", "amber", "javascript"),
  jsx: glyph("component", "sky", "javascript"),
  json: glyph("braces", "amber", "json"),
  jsonc: glyph("braces", "amber", "json"),
  json5: glyph("braces", "amber", "json"),
  jsonl: glyph("braces", "amber", "json"),
  ipynb: glyph("notebook", "orange", "json"),
  rs: glyph("rust", "orange", "rust"),
  py: glyph("python", "blue", "python"),
  pyi: glyph("python", "blue", "python"),
  go: glyph("go", "teal", "go"),
  c: glyph("hex", "blue", "c"),
  h: glyph("hex", "violet", "c"),
  hh: glyph("cpp", "violet", "cpp"),
  hxx: glyph("cpp", "violet", "cpp"),
  cpp: glyph("cpp", "blue", "cpp"),
  cc: glyph("cpp", "blue", "cpp"),
  cxx: glyph("cpp", "blue", "cpp"),
  hpp: glyph("cpp", "violet", "cpp"),
  cu: glyph("cpp", "green", "cpp"),
  cs: glyph("grid", "green", "csharp"),
  java: glyph("cup", "red", "java"),
  kt: glyph("kite", "violet", "kotlin"),
  kts: glyph("kite", "violet", "kotlin"),
  swift: glyph("swift", "orange", "swift"),
  m: glyph("code", "blue", "objectivec"),
  rb: glyph("gem", "red", "ruby"),
  php: glyph("code", "violet", "php"),
  lua: glyph("moon", "blue", "lua"),
  pl: glyph("code", "sky", "perl"),
  r: glyph("code", "blue", "r"),
  dart: glyph("code", "sky", "dart"),
  scala: glyph("code", "red", "scala"),
  ex: glyph("gem", "violet", "elixir"),
  exs: glyph("gem", "violet", "elixir"),
  erl: glyph("code", "red", "erlang"),
  hs: glyph("lambda", "violet", "haskell"),
  ml: glyph("lambda", "orange", "ocaml"),
  clj: glyph("braces", "green", "clojure"),
  jl: glyph("code", "violet", "julia"),
  groovy: glyph("code", "teal", "groovy"),
  gradle: glyph("code", "teal", "groovy"),
  nix: glyph("grid", "blue", "nix"),
  zig: glyph("bolt", "amber"),
  sql: glyph("database", "pink", "sql"),
  graphql: glyph("network", "pink", "graphql"),
  gql: glyph("network", "pink", "graphql"),
  proto: glyph("network", "teal", "protobuf"),
  sh: SHELL,
  bash: SHELL,
  zsh: SHELL,
  fish: SHELL,
  ps1: glyph("terminal", "blue", "powershell"),
  bat: glyph("terminal", "grey"),
  cmd: glyph("terminal", "grey"),
  html: HTML,
  htm: HTML,
  xhtml: HTML,
  xml: glyph("code", "teal", "xml"),
  xsl: glyph("code", "teal", "xml"),
  plist: glyph("code", "grey", "xml"),
  vue: glyph("vue", "green", "xml"),
  svelte: glyph("svelte", "orange", "xml"),
  css: glyph("cascade", "violet", "css"),
  scss: glyph("cascade", "pink", "scss"),
  sass: glyph("cascade", "pink", "scss"),
  less: glyph("cascade", "blue", "less"),
  md: glyph("markdown", "sky", "markdown"),
  markdown: glyph("markdown", "sky", "markdown"),
  mdx: glyph("markdown", "amber", "markdown"),
  tex: glyph("lines", "teal", "latex"),
  bib: glyph("lines", "grey", "latex"),
  yaml: glyph("tree", "pink", "yaml"),
  yml: glyph("tree", "pink", "yaml"),
  toml: CONFIG,
  ini: CONFIG,
  cfg: CONFIG,
  conf: CONFIG,
  properties: glyph("gear", "grey", "properties"),
  env: ENV,
  editorconfig: CONFIG,
  lock: glyph("lock", "grey"),
  txt: glyph("lines", "grey"),
  log: glyph("lines", "grey"),
  csv: glyph("table", "green"),
  tsv: glyph("table", "green"),
  diff: glyph("diff", "red", "diff"),
  patch: glyph("diff", "red", "diff"),
  cmake: glyph("build", "green", "cmake"),
  mk: glyph("build", "orange", "makefile"),
  png: PICTURE,
  jpg: PICTURE,
  jpeg: PICTURE,
  gif: PICTURE,
  webp: PICTURE,
  avif: PICTURE,
  bmp: PICTURE,
  ico: PICTURE,
  svg: glyph("vector", "amber", "xml"),
  svgz: glyph("vector", "amber"),
  mp3: SOUND, m4a: SOUND, wav: SOUND, flac: SOUND, ogg: SOUND, aac: SOUND, opus: SOUND,
  mp4: VIDEO, m4v: VIDEO, mov: VIDEO, avi: VIDEO, mkv: VIDEO, webm: VIDEO,
  woff2: FONT, woff: FONT, otf: FONT, ttf: FONT,
  mmd: DIAGRAM, mermaid: DIAGRAM,
  db: glyph("database", "blue"),
  sqlite: glyph("database", "blue"),
  sqlite3: glyph("database", "blue"),
  bin: BINARY, exe: BINARY, dll: BINARY, so: BINARY, dylib: BINARY, o: BINARY,
  doc: glyph("document", "blue"),
  odt: glyph("document", "blue"),
  ppt: glyph("slides", "orange"),
  pdf: glyph("pdf", "red"),
  docx: glyph("document", "blue"),
  pptx: glyph("slides", "orange"),
  xlsx: glyph("table", "green"),
  xlsm: glyph("table", "green"),
  xls: glyph("table", "green"),
  ods: glyph("table", "teal"),
  zip: ARCHIVE,
  tar: ARCHIVE,
  gz: ARCHIVE,
  tgz: ARCHIVE,
  xz: ARCHIVE,
  "7z": ARCHIVE,
  rar: ARCHIVE,
  zst: ARCHIVE, bz2: ARCHIVE, whl: ARCHIVE, jar: ARCHIVE, apk: ARCHIVE,
  wasm: glyph("chip", "violet"),
};

// Files known by their whole name, lower case.
const BY_NAME: Record<string, FileType> = {
  dockerfile: glyph("package", "blue", "dockerfile"),
  containerfile: glyph("package", "blue", "dockerfile"),
  makefile: glyph("build", "orange", "makefile"),
  "cmakelists.txt": glyph("build", "green", "cmake"),
  "nginx.conf": glyph("gear", "green", "nginx"),
  ".gitignore": GIT,
  ".gitattributes": GIT,
  ".gitmodules": glyph("git", "orange", "ini"),
  ".dockerignore": glyph("package", "grey"),
  ".npmrc": CONFIG,
  ".editorconfig": CONFIG,
  ".bashrc": SHELL,
  ".zshrc": SHELL,
  ".profile": SHELL,
  license: glyph("seal", "amber"),
  readme: glyph("readme", "blue"),
  "readme.md": README,
  "readme.markdown": README,
  "agents.md": INSTRUCTIONS,
  "claude.md": INSTRUCTIONS,
  "gemini.md": INSTRUCTIONS,
  "skill.md": glyph("skill", "teal", "markdown"),
  "changelog.md": glyph("changes", "violet", "markdown"),
  "package.json": glyph("manifest", "red", "json"),
  "cargo.toml": glyph("manifest", "orange", "ini"),
  "pyproject.toml": glyph("manifest", "blue", "ini"),
  "package-lock.json": glyph("lock", "grey", "json"),
};

/** Filename badges such as LICENSE take priority over the suffix for
 * icons. Diffs still wrap the Markdown content of LICENSE.md. */
export function markdownPath(path: string): boolean {
  return BY_EXTENSION[extension(path)]?.language === "markdown";
}

/** Formats the local player can offer independently of filename badges. */
export function videoPath(path: string): boolean {
  return ["mp4", "m4v", "webm"].includes(extension(path));
}

/** What the file called `path` is. A name nothing is known of is a plain
 *  page. */
export function fileType(path: string): FileType {
  const name = baseName(path).toLowerCase();
  if (Object.hasOwn(BY_NAME, name)) return BY_NAME[name];
  // `.env.local`, `Dockerfile.dev`: the first part says what it is.
  if (name === ".env" || name.startsWith(".env.")) return ENV;
  if (name.startsWith("dockerfile.")) return BY_NAME.dockerfile;
  if (name.startsWith("license.")) return BY_NAME.license;
  if (name.startsWith("readme.") && name.endsWith(".md")) return README;
  const suffix = extension(name);
  return Object.hasOwn(BY_EXTENSION, suffix) ? BY_EXTENSION[suffix] : PLAIN;
}

// A fence may name a language, an extension or a well-known file.
const fences = new Map(Object.entries({
  ...BY_NAME, ...BY_EXTENSION,
  "c++": BY_EXTENSION.cpp, "c#": BY_EXTENSION.cs, "objective-c": BY_EXTENSION.m,
  shell: SHELL, shellscript: SHELL, console: SHELL, text: BY_EXTENSION.txt, plaintext: BY_EXTENSION.txt,
}));
for (const type of Object.values(BY_EXTENSION)) {
  if (type.language && !fences.has(type.language)) fences.set(type.language, type);
}

export function fenceType(named: string): FileType | undefined {
  return fences.get(named);
}

/** Only constant file table values reach the HTML used by Markdown and CodeMirror. */
export function fileSvg({ mark, tone }: FileType): string {
  return `<span class="file-icon" data-tone="${tone}" data-mark="${mark}" aria-hidden="true">` +
    fileGlyphSvg(mark) + "</span>";
}
