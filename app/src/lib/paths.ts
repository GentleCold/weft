// Telling paths on an agent's machine from addresses on the web.

/** The path a Markdown link or image points at when it names a file on the
 *  agent's machine; null when it is a web address or a link within the page. */
export function localPath(href: string): string | null {
  if (!href || href.startsWith("#")) return null;
  if (href.startsWith("file://")) return decode(href.slice("file://".length));
  // A drive letter is a Windows path, and a number after the colon the line
  // of a file (`main.rs:12`); any other scheme is not a file.
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) && !/^[a-z]:[\\/]/i.test(href) && !/^[^:]+:\d+(:\d+)?$/.test(href)) return null;
  return decode(href);
}

/** A path as an agent names a place in a file, `src/main.rs:12` or
 *  `src/main.rs#L12`, taken apart: the file and the line, if one is named. */
export function placeOf(path: string): { path: string; line?: number } {
  const place = /^(.+?)(?::(\d+)(?::\d+)?|#L(\d+)(?:-L?\d+)?)$/.exec(path);
  return place ? { path: place[1], line: Number(place[2] ?? place[3]) } : { path };
}

/** The last part of a path. */
export function baseName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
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
