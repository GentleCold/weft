/** Only the address entered by the user can select the Worker. Keep ws:
 *  available for a relay running on this development machine. */
export function workerAddress(input: string): string | null {
  const text = input.trim();
  const match = /^(?:(https?|wss?):\/\/)?([^/?#@\\%\s]+)\/?$/i.exec(text);
  if (!match || text.length > 320) return null;
  try {
    const plain = /^(ws|http)$/i.test(match[1] ?? "");
    const url = new URL(`${plain ? "ws" : "wss"}://${match[2]}`);
    const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    if (!local && (plain || !url.hostname.includes(".") || url.hostname.length > 253 ||
      url.hostname.split(".").some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)))) return null;
    return url.origin;
  } catch {
    return null;
  }
}
