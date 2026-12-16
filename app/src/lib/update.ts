// Taking a new release: the desktop app replaces itself and starts again;
// on a phone the system installs the package the user downloads.

import { inTauri, phone } from "./device";

/** How this app takes a new release: it replaces itself ("self"), or the
 *  user downloads a package for the system to install ("package"). Null in
 *  a browser, where there is no app to replace. */
export const updates: "self" | "package" | null = !inTauri ? null : phone ? "package" : "self";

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

/** Downloads the displayed release of the desktop app, installs it and starts
 *  the app again. `onShare` hears how much has been downloaded, from 0 to
 *  1. Resolves with false when the release has nothing for this platform;
 *  rejects with what went wrong. */
export async function install(version: string, onShare: (share: number) => void, beforeRestart: () => void): Promise<boolean> {
  const { invoke, Channel } = await import("@tauri-apps/api/core");
  const progress = new Channel<number>();
  progress.onmessage = onShare;
  if (!await invoke<boolean>("download_update", { version, progress })) return false;
  beforeRestart();
  // No new edits between the last check and the native installer taking over.
  document.body.inert = true;
  try {
    await invoke("install_update", { version });
    return true;
  } finally {
    document.body.inert = false;
  }
}
