import type { NetChange } from "../proto";

interface Folder {
  name: string;
  dirs: Map<string, Folder>;
  files: NetChange[];
  count: number;
}

function folder(name: string): Folder {
  return { name, dirs: new Map(), files: [], count: 0 };
}

export interface ChangeRow {
  path: string;
  name: string;
  depth: number;
  count: number;
  file?: NetChange;
}

const { compare } = new Intl.Collator(undefined, { numeric: true });

/** One traversal order for the directory and next/previous file. A chain
 * of single-child folders takes one line. Walk iteratively for deep Git paths. */
export function changeTree(changes: readonly NetChange[]) {
  const root = folder("");
  for (const file of changes) {
    const parts = file.path.replace(/\/$/, "").split("/");
    parts.pop();
    let dir = root;
    for (const part of parts) {
      let child = dir.dirs.get(part);
      if (!child) dir.dirs.set(part, child = folder(part));
      dir = child;
      dir.count++;
    }
    dir.files.push(file);
  }

  const files: NetChange[] = [];
  const rows: ChangeRow[] = [];
  type Entry = { prefix: string; depth: number } & ({ dir: Folder } | { file: NetChange });
  const stack: Entry[] = [{ dir: root, prefix: "", depth: -1 }];
  while (stack.length) {
    const entry = stack.pop()!;
    const { prefix, depth } = entry;
    if ("file" in entry) {
      const { file } = entry;
      files.push(file);
      rows.push({ path: file.path, name: file.path.slice(prefix.length), depth, count: 1, file });
      continue;
    }
    let next = entry.dir;
    let path = prefix;
    if (depth >= 0) {
      const names = [next.name];
      while (!next.files.length && next.dirs.size === 1) {
        next = next.dirs.values().next().value!;
        names.push(next.name);
      }
      const name = names.join("/");
      path += name + "/";
      rows.push({ path, name, depth, count: next.count });
    }
    for (const file of next.files.sort((a, b) => compare(b.path, a.path))) {
      stack.push({ file, prefix: path, depth: depth + 1 });
    }
    for (const dir of [...next.dirs.values()].sort((a, b) => compare(b.name, a.name))) {
      stack.push({ dir, prefix: path, depth: depth + 1 });
    }
  }
  return { rows, files };
}
