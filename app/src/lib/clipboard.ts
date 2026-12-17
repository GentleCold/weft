// WebViews differ on navigator.clipboard permissions,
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

/** Keep clipboard files and Weft's private marker together. Never render
 *  markup from another application. */
export async function readTransfer(): Promise<DataTransfer> {
  const data = new DataTransfer();
  if (navigator.clipboard?.read) {
    try {
      for (const item of await navigator.clipboard.read()) {
        for (const type of item.types) {
          if (type === "text/plain" || type === "text/html") {
            data.setData(type, await (await item.getType(type)).text());
          } else if (type.startsWith("image/") && !data.files.length) {
            const blob = await item.getType(type);
            data.items.add(new File([blob], "image." + type.slice(6).replace(/[^a-z0-9]/gi, ""), { type }));
          }
        }
      }
      if (data.types.length) return data;
    } catch { /* Some WebViews allow only the native text API. */ }
  }
  data.setData("text/plain", await readText());
  return data;
}
