import { unzipSync } from "fflate";

// Reject oversized archives before allocating the contents of each member.
// Office packages never need filesystem access or executable objects.
export function officeZip(bytes: Uint8Array, select: (name: string) => boolean) {
  const names = new Set<string>();
  let total = 0;
  return unzipSync(bytes, {
    filter({ name, originalSize, size }) {
      total += Math.max(size, originalSize);
      if (!Number.isSafeInteger(total) || total > 64 * 1024 ** 2 || names.size >= 4096 ||
          name.length > 1024 || names.has(name) || name.split("/").includes("..")) throw new Error();
      names.add(name);
      return select(name);
    },
  });
}
