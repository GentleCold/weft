// What a file is, by its name: the mark and colour it is listed with, and
// the language its text is highlighted as.

import { baseName, extension } from "./paths";

export type FileGlyph =
  | "bolt"
  | "braces"
  | "build"
  | "chip"
  | "code"
  | "cpp"
  | "cup"
  | "database"
  | "diff"
  | "document"
  | "gem"
  | "go"
  | "grid"
  | "hex"
  | "kite"
  | "lambda"
  | "moon"
  | "network"
  | "package"
  | "python"
  | "rust"
  | "script"
  | "slides"
  | "swift"
  | "tree"
  | "typed"
  | "vue"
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
const ARCHIVE = glyph("box", "grey");
const GIT = glyph("git", "orange");

const BY_EXTENSION: Record<string, FileType> = {
  ts: glyph("typed", "blue", "typescript"),
  mts: glyph("typed", "blue", "typescript"),
  cts: glyph("typed", "blue", "typescript"),
  tsx: glyph("typed", "sky", "typescript"),
  js: glyph("script", "amber", "javascript"),
  mjs: glyph("script", "amber", "javascript"),
  cjs: glyph("script", "amber", "javascript"),
  jsx: glyph("script", "sky", "javascript"),
  json: glyph("braces", "amber", "json"),
  jsonc: glyph("braces", "amber", "json"),
  json5: glyph("braces", "amber", "json"),
  jsonl: glyph("braces", "amber", "json"),
  ipynb: glyph("braces", "orange", "json"),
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
  html: glyph("code", "orange", "xml"),
  htm: glyph("code", "orange", "xml"),
  xml: glyph("code", "teal", "xml"),
  xsl: glyph("code", "teal", "xml"),
  plist: glyph("code", "grey", "xml"),
  vue: glyph("vue", "green", "xml"),
  svelte: glyph("script", "orange", "xml"),
  css: glyph("grid", "violet", "css"),
  scss: glyph("grid", "pink", "scss"),
  sass: glyph("grid", "pink", "scss"),
  less: glyph("grid", "blue", "less"),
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
  env: CONFIG,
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
  svg: glyph("image", "amber", "xml"),
  pdf: glyph("lines", "red"),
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
