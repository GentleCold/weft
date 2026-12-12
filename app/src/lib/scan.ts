// Reading a QR code with the camera. Only the phone app has one to read
// with; a desktop takes the code as text.

import { inTauri } from "./device";

export const canScan = inTauri && /Android|iPhone|iPad/.test(navigator.userAgent);

/** Opens the camera until it sees a QR code and resolves with what the code
 *  says. Null when the user turned back or the camera may not be used. */
export async function scanQr(): Promise<string | null> {
  try {
    const scanner = await import("@tauri-apps/plugin-barcode-scanner");
    let leave = await scanner.checkPermissions();
    if (leave !== "granted") leave = await scanner.requestPermissions();
    if (leave !== "granted") return null;
    return (await scanner.scan({ formats: [scanner.Format.QRCode] })).content;
  } catch {
    return null;
  }
}
