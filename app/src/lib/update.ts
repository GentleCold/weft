import { inTauri } from "./device";

export const releases = "https://github.com/GentleCold/weft/releases";

/** This app's version; "" in a browser, during development: only the shell
 *  carries one. */
export async function appVersion(): Promise<string> {
  if (!inTauri) return "";
  try {
    const { getVersion } = await import("@tauri-apps/api/app");
    return await getVersion();
  } catch {
    return "";
  }
}

export const clientVersion = appVersion();

/** True when `version` is a later release than `than`. False when either
 *  is not MAJOR.MINOR.PATCH. */
export function newer(version: string, than: string): boolean {
  const parts = (text: string) => /^(\d+)\.(\d+)\.(\d+)$/.exec(text)?.slice(1).map(Number);
  const [a, b] = [parts(version), parts(than)];
  if (!a || !b) return false;
  const at = a.findIndex((part, index) => part !== b[index]);
  return at >= 0 && a[at] > b[at];
}

/** A direct check is usable before pairing and after a protocol mismatch. */
export async function checkVersion(announced: string[]) {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<[version: string | null, unavailable: string[], invalid: string[]]>("check_app_update", { announced });
}

export async function install(version: string, onShare: (share: number) => void, beforeRestart: () => void) {
  const { invoke, Channel } = await import("@tauri-apps/api/core");
  const progress = new Channel<number>();
  progress.onmessage = onShare;
  try {
    if (!await invoke<boolean>("download_update", { version, progress })) return "missing";
  } finally {
    // A queued IPC message must not revive a completed or failed download.
    progress.onmessage = () => {};
  }
  beforeRestart();
  // No new edits between the last check and the native installer taking over.
  const inert = document.body.inert;
  document.body.inert = true;
  try {
    // Desktop restarts. Android may first open the per-app permission screen.
    const opened = await invoke<boolean | void>("install_update", { version });
    return opened === false ? "permission" : "installing";
  } finally {
    document.body.inert = inert;
  }
}
