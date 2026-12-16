// Plain text only. WebViews differ on navigator.clipboard permissions,
// especially when a terminal owns the selection instead of the document.
import { inTauri } from "./device";

export async function writeText(text: string): Promise<void> {
  if (inTauri) return (await import("@tauri-apps/plugin-clipboard-manager")).writeText(text);
  return navigator.clipboard.writeText(text);
}

export async function readText(): Promise<string> {
  if (inTauri) return (await import("@tauri-apps/plugin-clipboard-manager")).readText();
  return navigator.clipboard.readText();
}
