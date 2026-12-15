// What a file is, by its name: the mark and colour it is listed with, and
// the language its text is highlighted as.

import { baseName, extension } from "./paths";

/** A drawn mark, for kinds that have no two letters of their own. */
export type FileGlyph =
  | "page"
  | "lines"
  | "image"
  | "gear"
  | "lock"
  | "git"
  | "terminal"
  | "markdown"
  | "table"
  | "box";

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
  /** One or two letters, or a drawn mark. */
  mark: string | { glyph: FileGlyph };
  tone: FileTone;
  /** A language highlight.js knows; empty for plain text. */
  language: string;
}

const glyph = (name: FileGlyph, tone: FileTone, language = ""): FileType => ({ mark: { glyph: name }, tone, language });
const letters = (mark: string, tone: FileTone, language = ""): FileType => ({ mark, tone, language });

const PLAIN = glyph("page", "grey");
const CONFIG = glyph("gear", "grey", "ini");
const SHELL = glyph("terminal", "green", "bash");
const PICTURE = glyph("image", "teal");
const ARCHIVE = glyph("box", "grey");
const GIT = glyph("git", "orange");

const BY_EXTENSION: Record<string, FileType> = {
  ts: letters("TS", "blue", "typescript"),
  mts: letters("TS", "blue", "typescript"),
  cts: letters("TS", "blue", "typescript"),
  tsx: letters("TS", "sky", "typescript"),
  js: letters("JS", "amber", "javascript"),
  mjs: letters("JS", "amber", "javascript"),
  cjs: letters("JS", "amber", "javascript"),
  jsx: letters("JS", "sky", "javascript"),
  json: letters("{}", "amber", "json"),
  jsonc: letters("{}", "amber", "json"),
  json5: letters("{}", "amber", "json"),
  jsonl: letters("{}", "amber", "json"),
  ipynb: letters("{}", "orange", "json"),
  rs: letters("RS", "orange", "rust"),
  py: letters("PY", "blue", "python"),
  pyi: letters("PY", "blue", "python"),
  go: letters("GO", "teal", "go"),
  c: letters("C", "blue", "c"),
  h: letters("H", "violet", "c"),
  cpp: letters("C+", "blue", "cpp"),
  cc: letters("C+", "blue", "cpp"),
  cxx: letters("C+", "blue", "cpp"),
  hpp: letters("H+", "violet", "cpp"),
  cu: letters("C+", "green", "cpp"),
  cs: letters("C#", "green", "csharp"),
  java: letters("JV", "red", "java"),
  kt: letters("KT", "violet", "kotlin"),
  kts: letters("KT", "violet", "kotlin"),
  swift: letters("SW", "orange", "swift"),
  m: letters("M", "blue", "objectivec"),
  rb: letters("RB", "red", "ruby"),
  php: letters("PH", "violet", "php"),
  lua: letters("LU", "blue", "lua"),
  pl: letters("PL", "sky", "perl"),
  r: letters("R", "blue", "r"),
  dart: letters("DA", "sky", "dart"),
  scala: letters("SC", "red", "scala"),
  ex: letters("EX", "violet", "elixir"),
  exs: letters("EX", "violet", "elixir"),
  erl: letters("ER", "red", "erlang"),
  hs: letters("HS", "violet", "haskell"),
  ml: letters("ML", "orange", "ocaml"),
  clj: letters("CJ", "green", "clojure"),
  jl: letters("JL", "violet", "julia"),
  groovy: letters("GR", "teal", "groovy"),
  gradle: letters("GR", "teal", "groovy"),
  nix: letters("NX", "blue", "nix"),
  zig: letters("ZG", "amber"),
  sql: letters("DB", "pink", "sql"),
  graphql: letters("GQ", "pink", "graphql"),
  gql: letters("GQ", "pink", "graphql"),
  proto: letters("PB", "teal", "protobuf"),
  sh: SHELL,
  bash: SHELL,
  zsh: SHELL,
  fish: SHELL,
  ps1: glyph("terminal", "blue", "powershell"),
  bat: glyph("terminal", "grey"),
  cmd: glyph("terminal", "grey"),
  html: letters("<>", "orange", "xml"),
  htm: letters("<>", "orange", "xml"),
  xml: letters("<>", "teal", "xml"),
  xsl: letters("<>", "teal", "xml"),
  plist: letters("<>", "grey", "xml"),
  vue: letters("V", "green", "xml"),
  svelte: letters("S", "orange", "xml"),
  css: letters("#", "violet", "css"),
  scss: letters("#", "pink", "scss"),
  sass: letters("#", "pink", "scss"),
  less: letters("#", "blue", "less"),
  md: glyph("markdown", "sky", "markdown"),
  markdown: glyph("markdown", "sky", "markdown"),
  mdx: glyph("markdown", "amber", "markdown"),
  tex: letters("TX", "teal", "latex"),
  bib: letters("TX", "grey", "latex"),
  yaml: letters("Y", "pink", "yaml"),
  yml: letters("Y", "pink", "yaml"),
  toml: CONFIG,
  ini: CONFIG,
  cfg: CONFIG,
  conf: CONFIG,
  properties: glyph("gear", "grey", "properties"),
  env: CONFIG,
  editorconfig: CONFIG,
  lock: glyph("lock", "grey"),
  txt: glyph("lines", "grey"),
  log: glyph("lines", "grey"),
  csv: glyph("table", "green"),
  tsv: glyph("table", "green"),
  diff: letters("±", "red", "diff"),
  patch: letters("±", "red", "diff"),
  cmake: letters("MK", "green", "cmake"),
  mk: letters("MK", "orange", "makefile"),
  png: PICTURE,
  jpg: PICTURE,
  jpeg: PICTURE,
  gif: PICTURE,
  webp: PICTURE,
  avif: PICTURE,
  bmp: PICTURE,
  ico: PICTURE,
  svg: glyph("image", "amber", "xml"),
  pdf: glyph("lines", "red"),
  docx: letters("W", "blue"),
  pptx: letters("P", "orange"),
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
  wasm: letters("WA", "violet"),
};

// Files known by their whole name, lower case.
const BY_NAME: Record<string, FileType> = {
  dockerfile: letters("DK", "blue", "dockerfile"),
  containerfile: letters("DK", "blue", "dockerfile"),
  makefile: letters("MK", "orange", "makefile"),
  "cmakelists.txt": letters("MK", "green", "cmake"),
  "nginx.conf": glyph("gear", "green", "nginx"),
  ".gitignore": GIT,
  ".gitattributes": GIT,
  ".gitmodules": glyph("git", "orange", "ini"),
  ".dockerignore": letters("DK", "grey"),
  ".npmrc": CONFIG,
  ".bashrc": SHELL,
  ".zshrc": SHELL,
  ".profile": SHELL,
  license: glyph("lines", "amber"),
  "package-lock.json": glyph("lock", "grey", "json"),
};

/** What the file called `path` is. A name nothing is known of is a plain
 *  page. */
export function fileType(path: string): FileType {
  const name = baseName(path).toLowerCase();
  const named = BY_NAME[name];
  if (named) return named;
  // `.env.local`, `Dockerfile.dev`: the first part says what it is.
  if (name.startsWith(".env")) return CONFIG;
  if (name.startsWith("dockerfile.")) return BY_NAME.dockerfile;
  if (name.startsWith("license.")) return BY_NAME.license;
  return BY_EXTENSION[extension(path)] ?? PLAIN;
}

/** The language of a fenced block: what follows the fence is a language's
 *  name or, as often, the extension of a file in it. */
export function fenceLanguage(named: string): string {
  return BY_NAME[named]?.language || BY_EXTENSION[named]?.language || named;
}
