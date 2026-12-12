// The version of this app, as the Tauri shell knows it.

import { inTauri } from "./socket";

/** "" in a browser, during development: only the shell carries a version. */
export async function appVersion(): Promise<string> {
  if (!inTauri) return "";
  try {
    const { getVersion } = await import("@tauri-apps/api/app");
    return await getVersion();
  } catch {
    return "";
  }
}
