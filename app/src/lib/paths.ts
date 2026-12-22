// Telling paths on an agent's machine from addresses on the web.

/** A daemon upload keeps its random id across moves and renames. */
export function uploadId(path: string | undefined) {
  return path && /^[0-9a-f]{32}(?=[.-]|$)/i.exec(path.split(/[\\/]/).pop() ?? "")?.[0].toLowerCase();
}

/** The path a Markdown link or image points at when it names a file on the
 *  agent's machine; null when it is a web address or a link within the page. */
export function localPath(href: string): string | null {
  if (!href || href.startsWith("#")) return null;
  if (href.startsWith("file://")) return decode(href.slice("file://".length));
  // A drive letter is a Windows path, and a number after the colon the line
  // of a file (`main.rs:12`); any other scheme is not a file.
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) && !/^[a-z]:[\\/]/i.test(href) && !/^[^:]+:L?\d+(?::\d+|-L?\d+)?$/i.test(href)) return null;
  return decode(href);
}

/** A path as an agent names a place in a file, `src/main.rs:12` or
 *  `src/main.rs#L12`, taken apart: the file and the line, if one is named. */
export function placeOf(path: string): { path: string; line?: number } {
  const place = /^(.+?)(?::L?|#L)(\d+)(?:C\d+|:\d+)?(?:-L?\d+(?:C\d+|:\d+)?)?$/i.exec(path);
  return place ? { path: place[1], line: Number(place[2]) } : { path };
}

/** The last part of a path. */
export function baseName(path: string): string {
  let end = path.length;
  while (end && (path[end - 1] === "/" || path[end - 1] === "\\")) end--;
  if (!end) return path;
  const start = Math.max(path.lastIndexOf("/", end - 1), path.lastIndexOf("\\", end - 1)) + 1;
  return path.slice(start, end);
}

/** A path short enough for a title bar: whole when it is short, otherwise
 *  its last two parts. */
export function briefPath(path: string): string {
  if (path.length <= 28) return path;
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.length > 2 ? `…/${parts.slice(-2).join("/")}` : path;
}

/** The lower-case extension of a path, without the dot. */
export function extension(path: string): string {
  const name = baseName(path);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

const IMAGES = new Set(["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "svg"]);

export function isImagePath(path: string): boolean {
  return IMAGES.has(extension(path));
}

function decode(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/** The separator belongs to the remote machine. Drive and UNC roots
 * are single locations, including when the client runs on a phone. */
export function joinPath(dir: string, name: string): string {
  if (!dir) return name;
  const slash = dir.includes("\\") && !dir.includes("/") ? "\\" : "/";
  return dir.endsWith(slash) ? dir + name : dir + slash + name;
}

/** Compare Windows checkout paths from Git and restored thread records.
 * Keep the original spelling for display and for the daemon. */
export function checkoutKey(path: string): string {
  if (!/^(?:[a-z]:[\\/]|[\\/]{2})/i.test(path)) return path;
  const full = path.replaceAll("\\", "/").replace(/^\/\/\?\/UNC\//i, "//").replace(/^\/\/\?\/(?=[a-z]:\/)/i, "");
  return full.replace(/^[a-z]:/, (drive) => drive.toUpperCase());
}

/** Identity only. Resolving ".." lexically would change paths through symlinks. */
export function filePath(cwd: string | undefined, path: string): string {
  if (!cwd || !path || /^~([\\/]|$)/.test(path)) return path;
  const windows = /^(?:[a-z]:|\\\\)/i.test(cwd);
  const absolute = windows ? /^[a-z]:|^[\\/]/i.test(path) : path.startsWith("/");
  const full = absolute ? path : joinPath(cwd, path);
  return (windows ? full.replaceAll("\\", "/") : full).replace(/\/(?:\.\/)+/g, "/");
}

export function pathTrail(path: string): { name: string; path: string }[] {
  const root = /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+[\\/]?|[\\/]|~(?:[\\/]|$))/i.exec(path)?.[0] ?? "";
  const steps = root ? [{ path: root, name: root }] : [];
  let dir = root;
  const parts = path.slice(root.length).split(root.includes("\\") ? /[\\/]/ : "/");
  for (const name of parts) {
    if (!name || name === ".") continue;
    dir = joinPath(dir, name);
    steps.push({ name, path: dir });
  }
  return steps;
}
