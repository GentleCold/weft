// Narrow terminals wrap block characters before a camera can read them.
// Reassemble half-block rows from the original PTY stream, without opening
// the URL or persisting the contents of a code.
export function terminalQr(show: (image: string | null) => void) {
  const decoder = new TextDecoder();
  let rows: string[] = [];
  let tail = "";
  let generation = 0;
  let timer = 0;
  const finish = async () => {
    const lines = rows;
    rows = [];
    const width = Math.max(0, ...lines.map((line) => line.length));
    if (width < 21 || Math.abs(width - 2 * lines.length) > 10) return;
    const ticket = ++generation;
    const canvas = document.createElement("canvas");
    const unit = Math.min(10, Math.ceil(480 / width));
    canvas.width = (width + 8) * unit;
    canvas.height = (2 * lines.length + 8) * unit;
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = "#000";
    const inverted = lines[0].startsWith("████");
    for (const [y, line] of lines.entries()) {
      for (let x = 0; x < width; x++) {
        const cell = line[x] ?? " ";
        if (inverted !== "▀█".includes(cell)) ctx.fillRect((4 + x) * unit, (4 + 2 * y) * unit, unit, unit);
        if (inverted !== "▄█".includes(cell)) ctx.fillRect((4 + x) * unit, (5 + 2 * y) * unit, unit, unit);
      }
    }
    const { default: decode } = await import("jsqr");
    if (ticket !== generation) return;
    const picture = ctx.getImageData(0, 0, canvas.width, canvas.height);
    if (decode(picture.data, picture.width, picture.height)) show(canvas.toDataURL());
  };
  return (bytes: Uint8Array, reset: boolean) => {
    if (reset) {
      generation++;
      tail = "";
      rows = [];
      decoder.decode();
      show(null);
    }
    if (!tail && !rows.length && !bytes.includes(0xe2) && !bytes.includes(0x96)) return;
    window.clearTimeout(timer);
    const lines = (tail + decoder.decode(bytes, { stream: true })).split("\n");
    tail = lines.pop()!.slice(-512);
    for (const value of lines) {
      const line = value.replace(/\x1b\[[0-9;]*m|\r/g, "");
      if (/^[ ▄▀█]{15,200}$/.test(line) && rows.length < 110) rows.push(line);
      else if (rows.length) void finish().catch(() => {});
    }
    if (rows.length) timer = window.setTimeout(() => {
      if (/^[ ▄▀█]{15,200}$/.test(tail)) { rows.push(tail); tail = ""; }
      void finish().catch(() => {});
    }, 300);
  };
}
