// One 20-unit grid, a rounded pen and a solid accent thread. Crossings
// leave the background visible, including on selected rows.
const mark = (line: string, band = "", solid = false) => ({ line, band, solid });
const weave = (warp: string, weft: string) => mark(warp, weft, true);
export type Glyph = ReturnType<typeof mark>;

const dot = (x: number, y: number, r = 1.4) =>
  `M${x - r} ${y}a${r} ${r} 0 1 1 ${2 * r} 0a${r} ${r} 0 1 1 ${-2 * r} 0z`;
const right = mark("M7.5 4.5 12.3 9.3Q13 10 12.3 10.7L7.5 15.5");
const frame = "M5 3H15Q18 3 18 6V14Q18 17 15 17H5Q2 17 2 14V6Q2 3 5 3Z";
const page = "M6 2H11Q12 2 13 3L15 5Q16 6 16 7V16Q16 18 14 18H6Q4 18 4 16V4Q4 2 6 2Z";
const monitor = "M5 3H15Q18 3 18 6V11Q18 14 15 14H5Q2 14 2 11V6Q2 3 5 3ZM10 14V17M6 17.5H14";
const alarm = (face: string) => mark(dot(10, 11, 6.8) + face + "M5 16 4 18M15 16 16 18",
  "M1 5Q1.5 2 5 1L6.5 3Q4 4 3 6.5ZM19 5Q18.5 2 15 1L13.5 3Q16 4 17 6.5Z");
const bubble = "M6 3H14Q18 3 18 7V10Q18 14 14 14H10L5.5 17.5V14Q2 13.5 2 10V7Q2 3 6 3Z";
const tab = "M2 14V6Q2 3.5 4.5 3.5H7Q8 3.5 9 4.5L10.5 6H15.5Q18 6 18 8.5";
const twill = "M2 10H6C10 10 10 6 15 6H18V9H15C11 9 11 13 6 13H2Z";

const swatch = "M4 1.5H8V17Q8 19 6 19H4Z";
const ribbon = "M1.5 4H11V8H1.5Z";

// Two short warp ends and the final stitch pulled through them.
export const FINISH = ["M8 3 6.8 8M14 3 13.5 5M11.2 14.5 10.6 17", "M2 9 7.5 14.5 18 4"];

export const ICONS = {
  // Harness signatures, drawn at the same weight as the rest of the workbench.
  claude: weave("M9 1H11L11.3 6.4 14 2 16 3.2 13 8 18.4 5.8 19.1 8 13.5 10 19 11.6 18.2 14 " +
    "12.9 12.2 16 16.4 14.1 17.8 11.1 13.6 10.8 19H8.4L8.8 13.4 5.3 17.7 3.5 16 7.1 12 " +
    "1.7 14 1 11.6 6.1 10 1.1 8 2 5.9 7 8 4.3 3.3 6.3 2.3 9 6.8Z", ""),
  codex: weave("M2 5.8 10 1.5 18 5.8V14.2L10 18.5 2 14.2ZM5 7.8 7.7 10 5 12.3 6.3 13.7 " +
    "10.6 10 6.3 6.3ZM10.8 11.5V13.4H15.2V11.5Z", "M10 1.5 18 5.8V8L10 3.7Z"),
  agy: weave("M.8 16C4.6 14 4.8 3 10 3V6.8C7.7 6.8 7.5 15 3.6 17Z",
    "M10 3C15.2 3 15.4 14 19.2 16L16.4 17C12.5 15 12.3 6.8 10 6.8Z"),
  // The workbench
  autoplay: mark("M16 5A8 8 0 1 0 17 14M12 5H17V1", "M8 6 14 10 8 14Z"),
  takeOver: mark("M7 11V4Q9 1 10 4V8L16 9Q18 10 17 14L15 18H8L2 11Q2 8 7 11Z"),
  pause: weave("M4 3H8V17H4Z", "M12 3H16V17H12Z"),
  sound: mark("M2 8H5L10 4V16L5 12H2ZM13 7Q16 10 13 13M16 4Q21 10 16 16"),
  muted: mark("M2 8H5L10 4V16L5 12H2ZM13 8L18 13M18 8L13 13"),
  shuttle: weave("M2 13C2 7 11 1 18 2C18 8 10 15 2 13ZM6 10Q9 10 14 5Q9 6 6 10Z",
    "M1 15Q6 18 12 14Q15 12 19 14V17Q16 15 13 17Q6 21 1 17Z"),
  project: weave("M5 2H8V11H5ZM12 9H15V18H12ZM2 12H11V15H2ZM9 5H18V8H9Z",
    "M5 16H8V18H5ZM12 2H15V4H12ZM2 5H4V8H2ZM16 12H18V15H16Z"),
  addProject: weave(swatch + "M12 1.5H16V8H12Z", ribbon +
    "M1.5 12H7V16H1.5ZM13 9H16V12.5H19.5V15.5H16V19H13V15.5H9.5V12.5H13Z"),
  home: mark("M2 9 8 3.6Q10 1.8 12 3.6L18 9M4 9V15Q4 17 6 17H14Q16 17 16 15V9", "M8 17V12a2 2 0 0 1 4 0V17Z"),
  machine: mark(monitor),
  phone: mark("M7 2H13Q15.5 2 15.5 4.5V15.5Q15.5 18 13 18H7Q4.5 18 4.5 15.5V4.5Q4.5 2 7 2Z" +
    "M8 15H12", "M4 5H9C11 5 11 7 13 7H16V9H13C10 9 10 7 9 7H4Z"),
  client: mark("M3 13V6Q3 3.5 5.5 3.5H14.5Q17 3.5 17 6V13M1.5 14H18.5Q18 17 15 17H5Q2 17 1.5 14Z",
    "M6 9H8C10 9 10 6 13 6H14V8H13C11 8 11 11 8 11H6Z"),
  network: mark("M10 6V10M4 14Q4 10 8 10H12Q16 10 16 14" + dot(4, 16, 2) + dot(16, 16, 2), dot(10, 4, 3)),
  globe: mark(dot(10, 10, 8) + "M10 2Q3 10 10 18Q17 10 10 2Z", "M2 9Q10 10 18 9V11Q10 12 2 11Z"),
  qr: mark("M2 2H8V8H2ZM12 2H18V8H12ZM2 12H8V18H2Z",
    "M4 4H6V6H4ZM14 4H16V6H14ZM4 14H6V16H4ZM11 11H15V15H11ZM17 11H19V19H14V17H17ZM11 17H13V19H11Z"),
  lock: mark("M6 8H14Q17 8 17 11V15Q17 18 14 18H6Q3 18 3 15V11Q3 8 6 8V6a4 4 0 1 1 8 0V8",
    "M9 12a1 1 0 1 1 2 0V14a1 1 0 1 1-2 0Z"),
  inbox: mark("M2 11 5 4H15L18 11V16H2ZM2 11H7L8 13H12L13 11H18", "M7 7H13V9H7Z"),
  unread: mark("M18 9V16H2V5H11M2 5L10 11L14 8", dot(16, 4, 2.7)),
  sidebar: mark(frame + "M9 3V17", "M3 6H7V9H3ZM3 11H7V14H3Z"),
  panel: mark(frame + "M11 3V17", "M13 6H17V9H13ZM13 11H17V14H13Z"),
  rightStack: mark(frame + "M10 3V17M10 10H18"),
  topPair: mark(frame + "M2 10H18M10 3V10"),
  columns: mark(frame, "M8.5 3H11.5V17H8.5Z"),
  rows: mark(frame, "M2 8.5H18V11.5H2Z"),
  tiles: mark(frame + "M10 3V7M10 13V17", "M2 8.5H18V11.5H2Z"),
  tabs: mark("M2 8V6Q2 3 5 3H15Q18 3 18 6V14Q18 17 15 17H5Q2 17 2 14ZM10 3V8H18", "M2 6H10V9H2Z"),
  expand: mark("M3 8V5Q3 3 5 3H8M12 3H15Q17 3 17 5V8M3 12V15Q3 17 5 17H8M12 17H15Q17 17 17 15V12"),
  sliders: mark("M2 6H4M10 6H18M2 14H10M16 14H18", "M3 6Q7 0 11 6Q7 12 3 6Z" +
    "M9 14Q13 8 17 14Q13 20 9 14Z"),
  extension: mark("M2 5Q2 2 5 2T8 5V8H5Q2 8 2 5ZM12 12H15Q18 12 18 15T15 18 12 15Z",
    "M11.5 5Q11.5 1.5 15 1.5T18.5 5 15 8.5H11.5ZM1.5 15Q1.5 11.5 5 11.5H8.5V15Q8.5 18.5 5 18.5T1.5 15Z"),
  usage: weave("M2 10H6V17H2ZM8 5H12V17H8ZM14 2H18V17H14Z",
    "M1 13H5Q8 13 10 10Q12 7 15 7H19V10H15Q13 10 12 12Q9 16 5 16H1Z"),

  // Thread, message and execution
  fresh: mark(bubble, "M9 5H11V7.5H13.5V9.5H11V12H9V9.5H6.5V7.5H9Z"),
  thread: weave("M2 3H18V14H9L4 18V14H2ZM5 7V9H15V7Z", ""),
  conversation: mark(bubble, "M4.5 6H9Q11 6 12 8T15.5 10V12H14Q11 12 10 10T7.5 8H4.5ZM13 6H16V8H14Z"),
  side: mark("M5 3H11Q14 3 14 6V8Q14 11 11 11H9L5 14V11Q2 11 2 8V6Q2 3 5 3Z",
    "M8 13H11Q16 13 16 8V7Q19 7 19 10V12Q19 15 16 15V18L12 15H10Q8 15 8 13ZM5 6H11V8.5H5Z"),
  quote: mark("M3 11Q3 6 8 4M12 11Q12 6 17 4", dot(5.5, 12, 3.4) + dot(14.5, 12, 3.4)),
  wake: alarm("M10 7V11L13 12.5"),
  wakePaused: alarm("M8 8.5V13.5M12 8.5V13.5"),
  context: mark("M2 6 9 2.5Q10 2 11 2.5L18 6 11 9.5Q10 10 9 9.5ZM2 14 9 17.5Q10 18 11 17.5L18 14",
    "M1.5 8.5 10 12.5 18.5 8.5V11.5L10 15.5 1.5 11.5ZM6 4 9 2.5 14 7 11 8.5Z"),
  stash: mark("M4 6V5Q4 2 7 2H13Q16 2 16 5V6M2 8V13Q2 18 7 18H13Q18 18 18 13V8L11.5 11Q10 12 8.5 11Z",
    "M8 2H12V8.5L10 7.3 8 8.5Z"),
  history: mark("M2.5 4V8H6.5M3 8a7.3 7.3 0 1 1 1 6", "M9 5.5H11.5V9.5L15 12 13.5 14 9 10.5Z"),
  send: mark("M4 9.5 9.3 4.2Q10 3.5 10.7 4.2L16 9.5M10 4.5V16.5"),
  toLatest: mark("M10 3.5V16M4 10.5 9.3 15.8Q10 16.5 10.7 15.8L16 10.5"),
  leaveFence: mark("M3 4H12M3 8H9M17 5V11Q17 14 14 14H4M7.5 10.5 4 14 7.5 17.5"),
  insert: mark("M3 3H17M3 17H17M12 6 16.5 10 12 14", "M2 9H15V11H2Z"),
  steer: mark("M2 4Q7 4 9 10Q11 16 16 16", "M1.5 14C8 14 7 5 14 5V1.5L19 6.5 14 11.5V8C9 8 10 17 1.5 17Z"),
  queue: mark("M3 4H16M3 9H8M3 14H6", "M13 7H15.5V13.5L17.5 11.5 19 13 14.25 18 9 13 11 11.5 13 13.5Z"),
  stop: mark("", "M6 3.5H14Q16.5 3.5 16.5 6V14Q16.5 16.5 14 16.5H6Q3.5 16.5 3.5 14V6Q3.5 3.5 6 3.5Z"),
  warning: mark("M8.5 3.5Q10 1 11.5 3.5L18 15Q19 17.5 16.5 17.5H3.5Q1 17.5 2 15Z",
    "M9 7H11V12H9Z" + dot(10, 14, 1)),
  question: mark(bubble, dot(6, 8.5, 1.1) + dot(10, 8.5, 1.1) + dot(14, 8.5, 1.1)),
  bolt: mark("M11.5 2 4 11H9L8 18 16 8H11Z"),

  // Reading and review
  terminal: mark(frame + "M5.5 7 8.5 10 5.5 13", "M10 11.5H15.5V14H10Z"),
  review: mark("M6 5 2 10 6 15M14 5 18 10 14 15", "M10.5 3H13L9.5 17H7Z"),
  delta: mark(frame + "M10 3V17", "M4 9H8V11H4ZM13 7H15V9H17V11H15V13H13V11H11V9H13Z"),
  branch: mark("M5 6V14M15 7C15 13 5 8 5 14" + dot(5, 4, 2) + dot(5, 16, 2), dot(15, 4.4, 3)),
  fork: mark("M10 14C10 9 4 11 4 5M10 14C10 9 16 11 16 5" + dot(10, 16, 2),
    dot(4, 4, 2.8) + dot(16, 4, 2.8)),
  gather: mark("M5 5Q10 5 10 10Q10 15 5 15M10 10H17M14 6.5 17.5 10 14 13.5", dot(4, 5, 2.6) + dot(4, 15, 2.6)),
  rewind: mark("M7 3 2 8 7 13M3 8H13a4.5 4.5 0 0 1 0 9H10", "M8 15.6H13V18H8Q6 18 6 15.6Z"),
  external: mark("M7 4H6Q3 4 3 7V14Q3 17 6 17H13Q16 17 16 14V13M11 3H16Q17 3 17 4V9", "M7 11.5 16 2.5 17.5 4 8.5 13Z"),
  crop: mark("M5 2V12Q5 15 8 15H18M2 5H12Q15 5 15 8V18", "M7.5 8H12V12.5H7.5Z"),
  file: mark(page + "M11 2V5Q11 7 13 7H16", "M7 10H13V12H7ZM7 14H11V16H7Z"),
  folder: mark(tab + "V14Q18 17 15 17H5Q2 17 2 14Z", twill),
  openFolder: mark("M2 15V6Q2 3.5 4.5 3.5H7Q8 3.5 9 4.5L10.5 6H14Q16 6 16 8" +
    "M2 15 4 10Q4.5 9 6 9H18.5L16 15.5Q15.5 17 14 17H4Q2 17 2 15Z",
    "M4 9H16C12 9 11 12 7 12H3Z"),
  enterFolder: mark("M4 3V8Q4 12 8 12H16M13 8 17 12 13 16", dot(4, 4, 2.4)),
  fold: mark("M5 3H15Q17 3 17 5V10Q17 12 15 12H5Q3 12 3 10V5Q3 3 5 3Z", "M2 15H18Q18 17.5 15 17.5H5Q2 17.5 2 15Z"),
  pin: mark("M8 4 6.5 7Q5.5 8 3 8.5L11.5 17Q12 14 13 13.5L16 12M7 13 2.5 17.5",
    "M7 3Q9 1 11 3L17 9Q19 11 17 13Z"),
  unpin: mark("M3 3 17 17M7 13 2.5 17.5M5.5 7.7 3 8.5 11.5 17 12.3 14.5M14.6 12.7 16 12",
    "M7 3Q9 1 11 3L17 9Q19 11 17 13Z"),
  archive: mark("M3.5 7V14Q3.5 17 6.5 17H13.5Q16.5 17 16.5 14V7M8 10.5H12",
    "M3.5 2.5H16.5Q18.5 2.5 18.5 4.5V7H1.5V4.5Q1.5 2.5 3.5 2.5Z"),
  download: mark("M5.5 8 10 12.5 14.5 8M10 3V12",
    "M2 13.5H4.5V14.5Q4.5 15.5 6 15.5H14Q15.5 15.5 15.5 14.5V13.5H18V15Q18 18 15 18H5Q2 18 2 15Z"),
  search: mark(dot(8.5, 8.5, 6.2), "M11.6 13.8 13.8 11.6 18.3 16A1.6 1.6 0 0 1 16 18.3Z" +
    "M1.5 8Q3 2 8 1.5L7 4Q4 4 4 7Z"),
  clip: mark("M6.5 10.2 12 4.7a3.4 3.4 0 0 1 4.8 4.8L10 16.3a4.7 4.7 0 0 1-6.65-6.65L11 2",
    "M13.8 6.8a1 1 0 0 1 0 1.4L8.3 13.7a2.5 2.5 0 0 1-3.5-3.5L7.6 7.4 9 8.8" +
    " 6.2 11.6a.5.5 0 0 0 .7.7l5.5-5.5a1 1 0 0 1 1.4 0Z"),

  // Common actions
  plus: mark("M10 3V8M10 12V17", "M3 8.8H17a1.2 1.2 0 0 1 0 2.4H3a1.2 1.2 0 0 1 0-2.4Z"),
  minus: mark("M3 10H17"),
  up: mark("M4 9 9.3 3.7Q10 3 10.7 3.7L16 9M10 4V17"),
  back: mark("M12.5 4.5 7.7 9.3Q7 10 7.7 10.7L12.5 15.5"),
  down: mark("M4.5 7.5 9.3 12.3Q10 13 10.7 12.3L15.5 7.5"),
  chevron: right,
  forward: right,
  edit: mark("M3 17 4 12 13 3Q14 2 15 3L17 5Q18 6 17 7L8 16ZM10.5 5.5 14.5 9.5", "M12 16H18V18H12ZM4 12 8 16 3 17Z"),
  trash: mark("M3 5H17M5 8 5.7 15Q6 17.5 8 17.5H12Q14 17.5 14.3 15L15 8M8 5V3Q8 2 9 2H11Q12 2 12 3V5",
    "M9 9H11V15Q9 15 9 13Z"),
  close: mark("M4.5 4.5 15.5 15.5M15.5 4.5 4.5 15.5"),
  check: mark("M3 10 7.5 14.5Q8 15 8.5 14.5L17 5"),
  refresh: mark("M17 7A7.5 7.5 0 0 0 4 6M3 13A7.5 7.5 0 0 0 16 14", "M18 2V8.5H11.5ZM2 18V11.5H8.5Z"),
  copy: mark("M10 7H15Q17.5 7 17.5 9.5V15Q17.5 17.5 15 17.5H9.5Q7 17.5 7 15V9.5Q7 7 10 7ZM3 13V5.5Q3 3 5.5 3H13",
    "M7 12H9C12 12 11 7 15 7H17V9.5H15C13 9.5 13 14.5 9 14.5H7Z"),
  paste: mark("M6 4Q3 4 3 7V15Q3 18 6 18H14Q17 18 17 15V7Q17 4 14 4M7 10H13M7 14H10",
    "M8 1.5H12Q14 1.5 14 4T12 6H8Q6 6 6 4T8 1.5Z"),
  more: mark("", dot(4, 10, 1.6) + dot(10, 10, 1.6) + dot(16, 10, 1.6)),
  grip: mark("", [4, 10, 16].map((y) => dot(7, y, 1.5) + dot(13, y, 1.5)).join("")),
};

export type IconName = keyof typeof ICONS;

// CodeMirror and rendered Markdown also use the drawings. Only fixed
// paths and attributes from the icon and file type tables enter HTML.
function drawing({ line, band, solid }: Glyph, attrs = "") {
  return `<svg ${attrs}viewBox="0 0 20 20" aria-hidden="true"><path${solid ? ' class="strand"' : ''} d="${line}"/>` +
    `<path class="band" d="${band}"/></svg>`;
}

export function iconSvg(name: IconName): string {
  return drawing(ICONS[name], `class="icon icon-${name}" `);
}

export function fileGlyphSvg(mark: FileGlyph): string {
  return drawing(FILE_ICONS[mark]);
}

// File marks use thicker, flat strands. Their crossings still read at
// 16 px. The cutouts show the row colour, including over a selection.
const corner = "M12 1.5V5Q12 7 14 7H17";
const leaf = "M14 18H6Q3 18 3 15V5Q3 2 6 2H12L17 7V15Q17 18 14 18Z";
const angle = "M7 3.5 1 10 7 16.5 9 14.5 5 10 9 5.5ZM13 3.5 19 10 13 16.5 11 14.5 15 10 11 5.5Z";
const hex = "M17 5.5 11 2Q10 1.4 9 2L3 5.5Q2 6 2 7V13Q2 14 3 14.5L9 18Q10 18.6 11 18L17 14.5" +
  "L14.5 12.4 10 15 5 12V8L10 5 14.5 7.6Z";
const splice = "M2 12C7 12 10 6 15 6H18V9H15C11 9 8 15 2 15Z";

export const FILE_ICONS = {
  // Languages and source
  rust: weave("M8 1H12L12.6 3.3 14.9 2.5 17.5 5.1 16.7 7.4 19 8V12L16.7 12.6 17.5 14.9 14.9 17.5" +
    " 12.6 16.7 12 19H8L7.4 16.7 5.1 17.5 2.5 14.9 3.3 12.6 1 12V8L3.3 7.4 2.5 5.1 5.1 2.5 7.4 3.3Z" +
    dot(10, 10, 5.3), "M5 11C7 11 8 6 12 6L15 9C13 9 12 14 8 14Z"),
  python: weave("M5.5 6V4Q5.5 1 10 1T14.5 4V7Q14.5 9.4 12 9.4H8Q4.5 9.4 4.5 13V14Q1 14 1 10Q1 7 4 7H10V6Z" +
    dot(8.4, 3.7, 1), "M14.5 14V16Q14.5 19 10 19T5.5 16V13Q5.5 10.6 8 10.6H12Q15.5 10.6 15.5 7V6" +
    "Q19 6 19 10Q19 13 16 13H10V14Z" + dot(11.6, 16.3, 1)),
  go: weave("M18 6.5Q16 3 12.6 3A7 7 0 1 0 19 9H12V12H15.5A4 4 0 1 1 15.3 7.8Z",
    "M2 4H8L5 6.8H1ZM1 9H9L8 11.5H2ZM2 14H5L8 16.5H3Z"),
  hex: weave(hex, "M2 13 10 8 13 10 5 15Z"),
  cpp: weave(hex, "M8 7H10V9H12V11H10V13H8V11H6V9H8ZM15 7H17V9H19V11H17V13H15V11H13V9H15Z"),
  cup: weave("M2 8H15V9H17Q19 9 19 11Q19 15 14 15H13Q11 17 8 17Q2 17 2 8ZM14 13Q17 13 17 11H15Z",
    "M4 6.5C3 3 8 4 8 1Q11 4 6.5 6.5ZM10 6.5Q10 4 15 2Q16 4 12.5 6.5ZM2 17H16L14 19H4Z"),
  kite: weave("M2 2H10L6 7V15L2 18ZM4 14 10 8 18 18H2Z", "M2 12 12 2H18L2 18Z"),
  swift: weave("M2 6 12 12Q10 12 2 10C5 17 10 19 14 16Q16 15 19 18Q18 14 18 10Q18 6 11 2L14 10 6 2 9 8Z",
    "M1 5Q6 8 14 12Q8 16 1 5Z"),
  gem: weave("M1 8 6 2.5H14L19 8 10 18ZM5 8 10 13.5 15 8 13 5.5H7Z",
    "M5 3 15 3 10 16ZM1 8 6 8 4 11ZM14 8H19L16 11Z"),
  moon: weave("M11 2A8 8 0 1 0 18 11Q9 14 11 2Z", "M15 1Q15 5 19 5Q15 5 15 9Q15 5 11 5Q15 5 15 1Z"),
  lambda: weave("M3 2H8L16 15H19L17 18H14L6 5H3Z", "M2 18 7 9 9 12 6 18ZM12 2H18L16 5H14Z"),
  typed: weave("M8 5H12V15Q12 18 8 18ZM2 3H7V6H5V8H2ZM13 3H18V8H15V6H13Z",
    "M1.5 2H18.5V5.5H1.5ZM4 11Q10 12 16 8V11C13 14 7 15 4 14Z"),
  script: weave("M7 2H11V12C11 19 3 21 1 14L4.5 12.5C5.5 16 7 15 7 12Z",
    "M19 3C10 1 10 8 14 11C17 14 14 16 12 13L10 16C16 21 22 14 17 9Q13 5.5 18 6.5ZM2 5Q7 6 11 3V6.5Q7 9.5 2 8.5Z"),
  component: mark("M3 5C8 0 22 14 17 16C12 19 0 9 3 5ZM3 15C-1 10 12 1 17 4C21 8 7 20 3 15Z",
    dot(10, 10, 2.6)),
  code: weave(angle, "M11.7 2H14L8.3 18H6Z"),
  html: weave("M2 2H18L16.5 16 10 19 3.5 16ZM5 5 6 14 10 15.8 14 14 15 5Z",
    "M5 6H13L12.6 8.5H8V9.5H14L13.4 13 10 14.5 7 13.2V11.5L10 12.5 11.5 12H5.5Z"),
  cascade: weave("M1 3H19L16 6H1ZM4 10H11L14 7H4ZM7 14H18V17H7Z",
    "M1 16H4L12 8H19V11H13L5 19H1Z"),
  svelte: weave("M16 8C19 2 13 0 9 2L4 5Q1 7 3 11L6 9Q5 8 7 7L11 5Q14 4 13 7Z" +
    "M4 12C1 18 7 20 11 18L16 15Q19 13 17 9L14 11Q15 12 13 13L9 15Q6 16 7 13Z",
    "M3 10 7 8Q8 10 11 8L15 6 17 10 13 12Q12 10 9 12L5 14Z"),
  vue: weave("M1 3H5L10 12 15 3H19L10 18.5Z", "M6 3H14L10 10Z"),
  grid: weave("M7 2H10L7.5 18H4.5ZM13.5 2H16.5L14 18H11Z",
    "M2 5H12L11.5 8H1.5ZM17 5H19L18.5 8H16.5ZM1 12H4L3.5 15H.5ZM9 12H18L17.5 15H8.5Z"),
  terminal: mark(frame + "M5.5 7 8.5 10 5.5 13", "M10 11.5H16V14H10ZM1.5 5Q1.5 2.5 5 2.5H11L8 5Z"),
  bolt: weave("M2 3H18L10 12H6L11 6H2Z", "M18 17H2L10 8H14L9 14H18Z"),
  chip: mark("M5 5H15V15H5ZM8 2V5M12 2V5M8 15V18M12 15V18M2 8H5M2 12H5M15 8H18M15 12H18",
    "M7 7H13V10H10V13H7Z"),

  // Data, configuration and build tools
  braces: mark("M7.5 2.5Q5 2.5 5 6.5Q5 9 2 10Q5 11 5 13.5Q5 17.5 7.5 17.5M12.5 2.5Q15 2.5 15 6.5Q15 9 18 10" +
    "Q15 11 15 13.5Q15 17.5 12.5 17.5", "M6.5 10 10 6.5 13.5 10 10 13.5Z"),
  tree: mark("M3.5 3V11Q3.5 14 6.5 14H9M3.5 6H7", "M8.5 3H18V6Q18 8 16 8H8.5ZM9 11.5H18V14Q18 16.5 15 16.5H9Z"),
  gear: weave("M2 3H7V6H5V14H7V17H2ZM18 3H13V6H15V14H13V17H18ZM9 2H11V18H9Z", splice),
  lock: mark("M5.5 9V6.5a4.5 4.5 0 0 1 9 0V9M4 9H16V15Q16 17.5 13.5 17.5H6.5Q4 17.5 4 15Z",
    "M3 11H17V14H3Z"),
  env: mark("M6 3H14Q17 3 17 6V14Q17 17 14 17H6Q3 17 3 14V6Q3 3 6 3Z",
    "M5 12C5 5 11 8 15 5Q15 13 8 13L6 15H4L11 9Z"),
  database: weave("M2.5 5C2.5.5 17.5.5 17.5 5S2.5 9.5 2.5 5ZM2.5 12.5Q10 17 17.5 12.5V15C17.5 19.5 2.5 19.5 2.5 15Z",
    "M2.5 7.5Q10 12 17.5 7.5V11Q10 15.5 2.5 11Z"),
  network: mark("M10 6V9Q10 10 8 10H6Q4 10 4 13M10 9Q10 10 12 10H14Q16 10 16 13" + dot(10, 4.4, 2.4),
    dot(4, 15, 3) + dot(16, 15, 3)),
  diff: weave("M3 6H6V3H9V6H12V9H9V12H6V9H3Z", "M7 14H18V17H7Z"),
  git: mark("M6 6V14M6 14Q6 10 11 10Q15 10 15 6" + dot(6, 4.5, 2) + dot(6, 15.5, 2),
    "M11.5 4 15 .9 18.5 4 15 7.5Z"),
  build: weave("M2 14 9 7Q9 2 15 2L12 6 14 8 18 5Q18 12 12 11L5 18Q1 18 2 14Z",
    "M2 2.5H6L8.5 5 6 7.5ZM11 13 13 11 18 16 16 18Z"),
  package: weave("M1 10H14Q16 10 19 7Q18 17 9 17Q2 17 1 10Z",
    "M2 5H6V9H2ZM7.5 5H11.5V9H7.5ZM13 5H17V9H13ZM7.5.5H11.5V4H7.5Z"),
  manifest: mark("M2.5 6 10 2 17.5 6V14L10 18 2.5 14ZM2.5 6 10 10 17.5 6M10 10V18",
    "M5 4.5 8 3 15.5 7V12.5L12.5 14V8.5Z"),
  diagram: mark("M3 6V11Q3 14 6 14H8M11 5H14Q17 5 17 8V12M7 5 12 14",
    "M1.5 2H9V8H1.5ZM11 11H18.5V17H11Z"),

  // Paper, media and binary formats
  page: mark(leaf + corner, "M6 10H14V12H6ZM6 14H11V16H6Z"),
  lines: weave("M2 3H18V5.5H2ZM2 11H18V13.5H2ZM2 15H11V17.5H2Z", "M2 7H10V9.5H2ZM12 7H18V9.5H12Z"),
  markdown: weave("M1.5 16V4H4.5L7 8 9.5 4H12V16H9V10L7 13 4.5 10V16Z",
    "M14.5 4H17.5V11H20L16 16.5 12 11H14.5Z"),
  readme: mark("M2 4Q6 3 10 5Q14 3 18 4V16Q14 15 10 17Q6 15 2 16ZM10 5V17", "M12 3.5 15 3V11L13.5 10 12 11Z"),
  instructions: ICONS.context,
  skill: ICONS.shuttle,
  changes: mark("M4 5V15M10 5H18M10 10H15M10 15H17",
    dot(4, 5, 2.6) + dot(4, 15, 2.6)),
  seal: mark(dot(10, 8, 6) + "M6 13 4 18 10 16 16 18 14 13",
    "M5.5 8 7.2 6.3 9 8 12.8 4.5 14.5 6.4 9 11.6Z"),
  notebook: mark("M5 2.5H15Q17 2.5 17 4.5V15.5Q17 17.5 15 17.5H5ZM10 8 13 10 10 12",
    "M2 5H7V7.5H2ZM2 9H7V11.5H2ZM2 13H7V15.5H2Z"),
  image: mark(frame, "M2 14 7 8.5 11 13 14 10 18 14V16H2Z" + dot(13, 6.8, 1.8)),
  vector: mark("M2 15Q4 4 15 4M6 4H17M12 16 17 11",
    "M1 13H5V17H1ZM8 2H12V6H8ZM9 9 19 7 17 17Z" + dot(15, 11, 1.25)),
  document: mark(leaf + "M7 11H13M7 14H11", "M1 5H13L10 8H1Z"),
  pdf: mark(leaf, "M4 14Q8 12 9 7Q8 4 10 4Q12 4 11 8Q12 11 16 11V14Q12 14 10 11Q8 15 4 16Z"),
  slides: mark(monitor, "M5 8H7.5V12H5ZM9 5H11.5V12H9ZM13 7H15.5V12H13Z"),
  table: mark(frame + "M2 12H18M8 8V17", "M2 4H18V8H2ZM3 8H7V11H3Z"),
  box: mark(leaf, "M7 2H11V5H7ZM10 5H14V8H10ZM7 8H11V11H7ZM8 11H13V16H8Z"),
  music: weave("M7 5H9.5V14Q9.5 18 5 18C0 18 0 11 7 12ZM15 3H17.5V12Q17.5 16 13 16C8 16 8 9 15 10Z",
    "M7 4 17.5 1V5L7 8Z"),
  movie: mark(frame, "M8 6 14 10 8 14ZM2 3H6V6H2ZM8 3H12V6H8ZM14 3H18V6H14Z"),
  font: weave("M1 17 7 2H10L16 17H12L8.5 7 5 17Z", "M4 12Q12 12 18 6V10Q13 15 3 15Z"),
  binary: weave("M2 3H7V11H2ZM9 3H12V11H9ZM14 3H18V7H14Z", "M2 13H5V17H2ZM7 13H12V17H7ZM14 9H18V17H14Z"),
} satisfies Record<string, Glyph>;

export type FileGlyph = keyof typeof FILE_ICONS;

// Rush uses a second, smaller stamp on the weapon silhouette for each dye.
export const loomGlyphs = {
  needle: "M3 17 11 5Q15 0 18 3T15 9ZM13 7 15 5",
  wheel: dot(10, 10, 7) + dot(10, 10, 2) + "M3 10 6 6 10 8M10 17 6 14 8 10M17 10 14 14 10 12M10 3 14 6 12 10",
  bolt: "M12 2 3 12H9L8 18 17 8H11Z",
  mine: "M10 1 13 7 19 10 13 13 10 19 7 13 1 10 7 7Z" + dot(10, 10),
  grid: "M6 2V18M14 2V18M2 6H18M2 14H18",
  return: "M3 8 11 3 17 15 10 9 4 12ZM3 15Q6 18 11 16",
  twin: "M6 2 10 9 6 16 2 9ZM14 4 18 11 14 18 10 11Z",
  frost: "M10 2V18M3 6 17 14M3 14 17 6M7 4 10 6 13 4M7 16 10 14 13 16",
  pulse: dot(10, 10, 3) + "M5 4Q-1 10 5 16M15 4Q21 10 15 16",
  dye: "M10 2Q-4 17 10 18Q24 17 10 2ZM6 11Q6 14 9 14",
  power: "M2 6V14M5 4V16M15 4V16M18 6V14M5 10H15",
  haste: "M3 4 9 10 3 16M10 4 16 10 10 16",
  pierce: "M9 2V18M2 10H18L13 5M18 10 13 15",
  scope: "M3 8V3H8M12 3H17V8M17 12V17H12M8 17H3V12" + dot(10, 10, 3),
  crit: "M10 2 12 7 18 4 15 10 18 16 12 13 10 18 8 13 2 16 5 10 2 4 8 7Z",
  magnet: "M3 4H7V11A3 3 0 0 0 13 11V4H17V11A7 7 0 0 1 3 11ZM3 8H7M13 8H17",
  step: "M4 4H10L12 10 18 13V16H3ZM5 8H10M4 12H9",
  heart: "M10 17 3 10Q-1 2 6 3Q8 3 10 6Q12 3 14 3Q21 2 17 10Z",
  mend: "M7 2H13V7H18V13H13V18H7V13H2V7H7Z",
  shield: "M3 5 10 2 17 5V9Q17 15 10 18Q3 15 3 9ZM10 6V14",
  silk: "M2 8C11 16 15 6 10 4S2 18 18 13",
  knot: "M3 8 8 3 17 12 12 17ZM3 12 8 17 17 8 12 3Z",
  echo: "M3 6Q7 10 3 14M8 4Q14 10 8 16M13 2Q21 10 13 18",
  dash: "M2 6H8M2 14H8M5 10H17L11 4M17 10 11 16",
  lance: "M3 17 13 7M16 3 15 9 11 5ZM4 11 9 16",
  fan: "M10 17 2 6Q10 0 18 6ZM10 17 8 5M10 17 13 5",
  meteor: "M3 11 12 2M8 12 17 3M11 14 17 8" + dot(6, 14, 4),
  relay: dot(4, 15, 2) + dot(6, 5, 2) + dot(15, 8, 2) + "M4 13 6 7M8 5 13 7",
  wake: "M2 5Q6 9 10 5T18 5M2 10Q6 14 10 10T16 9M2 15Q6 19 10 15",
  spokes: "M9 1V5M9 13V17M2 5 5 7M13 11 16 13M2 13 5 11M13 7 16 5" + dot(9, 9, 4),
  seal: "M3 4H16V12H3ZM2 8H18M5 12V17M10 12V15",
  rime: "M10 1V19M2 5 18 15M2 15 18 5",
  cinder: "M9 2Q10 6 5 10C0 20 22 21 16 10L13 13Q16 7 9 2Z",
  tide: "M1 12C5 18 9 0 19 8M2 16H15",
  blight: "M4 16Q2 4 17 3Q17 17 4 16L12 9",
  volt: "M12 1 3 12H9L7 19 17 8H11Z",
  quartz: "M3 8 7 2H13L17 8 10 18ZM3 8H17",
  well: "M3 9H17V17H3ZM2 9 10 2 18 9M8 13H12M10 11V15",
  forge: "M2 5H18L14 10H11V14L15 17H5L9 14V10H6Z",
  bell: "M3 15H17L15 12V8A5 5 0 0 0 5 8V12ZM9 18H11M10 1V3",
  tower: "M3 2V7L6 9 5 17H15L14 9 17 7V2H13V5H11V2H9V5H7V2ZM10 12V15",
  gate: "M4 3V18M16 3V18M2 5H18M2 9H18M7 3H13",
  vault: "M2 8 5 4H15L18 8V16H2ZM2 9H18M9 9V12H11V9",
};

// Keep recipe marks separate from their component weapons and landmarks.
export const bondGlyphs = {
  arc: "M3 16 7 9 11 12 16 4M12 4H16V8" + dot(3, 16, 1.8),
  satellites: dot(10, 10, 3) + dot(15, 5, 2.5) + "M10 2A8 8 0 1 0 18 10",
  lattice: "M5 3V17M15 3V17M2 6H18M2 14H18M10 8V12M8 10H12",
  seam: "M4 2V18M16 2V18M3 6 9 9M3 11 9 14M11 9 17 6M11 14 17 11",
  shatter: "M7 3 2 8 7 17 10 11 7 9 10 3ZM14 4 18 8 13 16M14 4 12 9 15 11",
  plague: dot(6, 11, 4) + dot(13, 5, 2.5) + dot(15, 14, 2.5),
  tempest: "M5 2V10M2 4 8 8M2 8 8 4M14 3 7 13H12L10 18 18 8H13Z",
  forge: "M3 17 13 3 17 3 17 7 3 17ZM4 3V8M2 5.5H7M13 14V18M11 16H15",
  wake: "M2 7H6M3 11H8M2 15H5M13 3 15 8 19 10 15 12 13 17 11 12 7 10 11 8Z",
  shelter: "M3 5 10 2 17 5V9Q17 15 10 18Q3 15 3 9ZM7 9H13M10 6V12",
  feast: "M3 12Q10 19 17 12L15 17H5ZM10 2V11M6 6H14",
  rift: "M3 3 17 17M3 11 11 3M9 17 17 9M3 17 17 3",
  harvest: "M3 8 6 17H14L17 8M3 8H17M6 11H14M6 3 10 7 14 3",
  prism: "M3 17 5 5 8 7ZM6 17 13 3 15 6ZM10 17 17 10 18 13Z",
  razor: "M2 6H6M2 10H4M2 14H6" + dot(12, 10, 6) + "M9 12 15 8",
  thunder: "M10 3 4 11H9L8 17 15 8H10ZM3 4V7M17 13V16",
  blizzard: dot(10, 10, 7) + "M10 5V15M6 8 14 12M6 12 14 8",
  rebound: "M8 3 2 9 8 15M3 9H13Q18 9 18 14V17M10 5 14 9 10 13",
  halo: "M10 16 5 10Q3 5 8 6L10 8 12 6Q17 5 15 10ZM3 4Q-1 10 3 16M17 4Q21 10 17 16",
  snare: "M2 9 9 2M3 15 15 3M9 18 18 9M2 10 10 18M5 5 15 15M10 2 18 10",
  crossfire: "M2 7H11V2M7 17V12H2M18 13H9V18M13 3V8H18",
  bloom: "M10 1 13 7 19 10 13 13 10 19 7 13 1 10 7 7ZM7 10 10 7 13 10 10 13Z",
  mirror: "M10 2V18M3 5 7 10 3 15ZM17 5 13 10 17 15Z",
  blossom: "M10 8C1 1 19 1 10 8ZM12 10C19 1 19 19 12 10ZM10 12C1 19 19 19 10 12ZM8 10C1 1 1 19 8 10Z",
};
