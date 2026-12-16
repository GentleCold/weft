import type { Release } from "../../app/src/proto";
import type { Vault } from "./vault";

const repo = "https://github.com/GentleCold/weft";
type Cached = { worker: string; next: number; release?: Release };

/** Cold starts and several simultaneous clients share the same daily check.
 *  The release manifest supplies only a version. Links always use our repo. */
export function checkRelease(vault: Vault, worker: string) {
  let pending: Promise<Cached> | undefined;
  let known: Cached | undefined;

  async function latest() {
    const previous = known ?? await vault.read<Cached>("release");
    if (previous && previous.worker === worker && previous.next > Date.now()) return previous;
    const result: Cached = { worker, next: Date.now() + 3600000,
      release: previous?.worker === worker ? previous.release : undefined };
    try {
      const response = await fetch(repo + "/releases/latest/download/latest.json", {
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw new Error("no manifest");
      const version = (await response.json<{ version: string }>()).version.replace(/^v/, "");
      if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("invalid version");
      if (/^\d+\.\d+\.\d+$/.test(worker) && version.localeCompare(worker, "en", { numeric: true }) < 0) {
        throw new Error("stale manifest");
      }
      result.release = { version, page: repo + "/releases/tag/v" + version,
        apk: repo + "/releases/download/v" + version + "/Weft-v" + version + "-android-arm64.apk" };
      result.next = Date.now() + 86400000;
    } catch { /* Keep the last good result while the host is unavailable. */ }
    await vault.put("release", result);
    return result;
  }

  return async () => {
    pending ??= latest().finally(() => { pending = undefined; });
    known = await pending;
    return known.release;
  };
}
