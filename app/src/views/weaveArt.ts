import { crossing, GOLD, palettes, type Fabric } from "../lib/weaving";

function noise(i: number) {
  const n = Math.sin(i * 18.37 + 7.42) * 4739.21;
  return n - Math.floor(n);
}

// One repeat of a twisted yarn. The edges meet on the next crossing.
// A small atlas keeps the cost of a new pick proportional to the cloth area.
function yarns(colors: string[]) {
  const tile = document.createElement("canvas");
  tile.width = 48 * colors.length;
  tile.height = 96;
  const c = tile.getContext("2d")!;
  colors.forEach((color, i) => {
    for (const vertical of [false, true]) {
      c.save();
      c.translate(i * 48 + 24, vertical ? 72 : 24);
      if (vertical) c.rotate(Math.PI / 2);
      c.beginPath();
      c.rect(-24, -22, 48, 44);
      c.clip();
      c.fillStyle = color;
      c.fillRect(-24, -22, 48, 44);
      const light = c.createLinearGradient(0, -22, 0, 22);
      light.addColorStop(0, "#170f0875");
      light.addColorStop(.22, i === GOLD ? "#fff7b9ae" : "#fff5d849");
      light.addColorStop(.53, "#fffcf309");
      light.addColorStop(.82, "#2a150f22");
      light.addColorStop(1, "#140e0a91");
      c.fillStyle = light;
      c.fillRect(-24, -22, 48, 44);
      for (let k = -4; k < 10; k++) {
        c.beginPath();
        c.moveTo(8 * k, -22);
        c.bezierCurveTo(8 * k - 2, -6, 8 * k - 17, 8, 8 * k - 17, 22);
        c.strokeStyle = "#2618132b";
        c.lineWidth = 2.8;
        c.stroke();
        c.translate(2, 0);
        c.strokeStyle = i === GOLD ? "#fff9adab" : "#fffceb4a";
        c.lineWidth = 1.6;
        c.stroke();
        c.translate(-2, 0);
      }
      c.restore();
    }
  });
  return tile;
}

let atlas: HTMLCanvasElement | undefined;
let last = -1;
export type Face = "front" | "back" | "draft";
export function drawFabric(canvas: HTMLCanvasElement, fabric: Fabric, face: Face, count: number, loom: boolean) {
  const { ends, rows, palette } = fabric;
  const colors = palettes[palette];
  if (!atlas || last !== palette) {
    atlas = yarns(colors);
    last = palette;
  }
  const draft = face === "draft", back = face === "back";
  const height = loom ? 24 : Math.max(1, rows.length);
  const start = loom ? Math.max(0, count - height) : 0;
  const margin = draft ? 0 : 2.1;
  const width = 36, dx = width / ends;
  const scale = canvas.width / (width + margin * 2);
  const h = Math.round((height + margin * 2) * scale);
  if (canvas.height !== h) canvas.height = h;
  const c = canvas.getContext("2d")!;
  c.setTransform(scale, 0, 0, scale, 0, 0);
  c.clearRect(0, 0, canvas.width / scale, h / scale);
  c.translate(margin, margin);
  c.fillStyle = draft ? "#fffdf7" : "#221719";
  c.fillRect(0, 0, width, count - start);
  if (!draft) {
    // Loose plies taper beyond the bound edge, with the same colour as the end.
    for (let x = 0; x < ends; x++) {
      const end = back ? ends - x - 1 : x;
      const ink = colors[fabric.warp[end]];
      for (const bottom of [false, true]) {
        const y = bottom ? count - start : 0;
        const sign = bottom ? 1 : -1;
        const length = loom ? (bottom ? height - y : 0) + 1 : 1.1 + noise(end) * .7;
        c.strokeStyle = ink;
        c.globalAlpha = loom ? .42 : .92;
        c.lineWidth = dx * (loom ? .09 : .15);
        for (let k = 1; k <= 5; k++) {
          const base = (x + k / 6) * dx;
          const bend = loom ? 0 : (noise(end * 13 + k) - .5) * .38;
          c.beginPath();
          c.moveTo(base, y);
          c.quadraticCurveTo(base, y + sign * length * .68, base + bend, y + sign * (length + bend));
          c.stroke();
        }
        c.globalAlpha = 1;
      }
    }
    if (loom) {
      for (const y of [-1.6, height + .55]) {
        const wood = c.createLinearGradient(0, y, 0, y + 1);
        for (const [i, color] of ["#996039", "#e7bb7d", "#b87945", "#633f2c"].entries()) {
          wood.addColorStop(i / 3, color);
        }
        c.fillStyle = wood;
        c.beginPath();
        c.roundRect(-1.4, y, 38.8, 1, .5);
        c.fill();
        c.fillStyle = "#714631";
        for (const x of [-.85, width + .35]) c.fillRect(x, y - .2, .5, 1.4);
      }
    }
  }
  // Darken only where a yarn actually dives under the next one.
  const shadow = c.createLinearGradient(0, 0, 0, .34);
  shadow.addColorStop(0, "#22100562");
  shadow.addColorStop(1, "#22100500");
  const cap = (x: number, y: number, side: number) => {
    c.save();
    c.translate(x + dx / 2, y + .5);
    c.scale(dx, 1);
    c.rotate(side * Math.PI / 2);
    c.translate(-.5, -.5);
    c.fillStyle = shadow;
    c.fillRect(0, 0, 1, .34);
    c.restore();
  };
  for (let i = start; i < count; i++) {
    const y = i - start;
    for (let j = 0; j < ends; j++) {
      const x = j * dx;
      const { warp, weft, over } = crossing(fabric, j, i, back);
      if (draft) {
        c.fillStyle = over ? "#303757" : "#fbf7ee";
        c.fillRect(x, y, dx - .04, .96);
        continue;
      }
      const strand = (vertical: boolean) => {
        c.drawImage(atlas!, (vertical ? warp : weft) * 48, vertical ? 48 : 0, 48, 48, x, y, dx + .025, 1.025);
      };
      // A thumbnail is only a few pixels per thread. Reserve the underlay
      // and contact shadows for full-size cloth and exported images.
      if (canvas.width < 400) {
        strand(over);
        continue;
      }
      strand(!over);
      strand(over);
      if (over) {
        if (i > 0 && !crossing(fabric, j, i - 1, back).over) cap(x, y, 0);
        if (i + 1 < count && !crossing(fabric, j, i + 1, back).over) cap(x, y, 2);
      } else {
        if (j > 0 && crossing(fabric, j - 1, i, back).over) cap(x, y, 3);
        if (j + 1 < ends && crossing(fabric, j + 1, i, back).over) cap(x, y, 1);
      }
    }
  }
}
