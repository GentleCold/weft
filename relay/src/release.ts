import type { Release } from "../../app/src/proto";
import type { Vault } from "./vault";

const repo = "https://github.com/GentleCold/weft";
type Cached = { next: number; release?: Release };

/** Cold starts and several simultaneous clients share the same daily check.
 *  The release manifest supplies only a version. Links always use our repo. */
export function checkRelease(vault: Vault) {
  let pending: Promise<Cached> | undefined;
  let known: Cached | undefined;

  async function latest() {
    const previous = known ?? await vault.read<Cached>("release");
    if (previous && previous.next > Date.now()) return previous;
    const result: Cached = { next: Date.now() + 3600000, release: previous?.release };
    try {
      const response = await fetch(repo + "/releases/latest/download/latest.json", {
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) throw new Error("no manifest");
      const version = (await response.json<{ version: string }>()).version.replace(/^v/, "");
      if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("invalid version");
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
    return known.release && { type: "release" as const, ...known.release };
  };
}
