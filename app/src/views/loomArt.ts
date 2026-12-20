import type { Landscape } from "../lib/weaving";

const palettes = [
  ["#ffedc7", "#ebbb6c", "#db6135", "#92aba1", "#377a79", "#194c53", "#183648"],
  ["#253457", "#ecae74", "#fff0bc", "#606599", "#424c7c", "#283955", "#152141"],
  ["#f7e0c7", "#d79069", "#b74936", "#dea17e", "#c16a54", "#813c40", "#432b42"],
  ["#e1e7ce", "#dbaa50", "#ed924c", "#91ab80", "#537968", "#315951", "#203c3d"],
];

type Brush = CanvasRenderingContext2D;

function band(c: Brush, x: number, y: number, w: number, h: number, colors: string[]) {
  const tint = c.createLinearGradient(0, y, 0, y + h);
  colors.forEach((color, i) => tint.addColorStop(i / (colors.length - 1), color));
  c.fillStyle = tint;
  c.beginPath();
  c.roundRect(x, y, w, h, Math.min(w, h) / 2);
  c.fill();
}

function noise(n: number) {
  const value = Math.sin(n * 127.1 + 31.7) * 43758.5453;
  return value - Math.floor(value);
}

// A seven-colour landscape on a 108 by 64 grid. The seed places the
// sun and ridgelines. A missed pick leaves a flax stitch in its place.
export function drawCloth(canvas: HTMLCanvasElement, piece: Landscape) {
  const c = canvas.getContext("2d")!;
  c.setTransform(canvas.width / 400, 0, 0, canvas.height / 252, 0, 0);
  c.clearRect(0, 0, 400, 252);
  const COLUMNS = 6;
  const { seed, stitches } = piece;
  const colors = palettes[seed % palettes.length];
  const linen = "#f6e7c6";
  const sun = 23 + Math.floor(noise(seed) * 62);
  const horizon = 19 + Math.floor(noise(seed + 1) * 4);
  const ridge = (x: number, layer: number) => {
    const offset = noise(seed + layer * 8) * 28;
    return 29 + layer * 6 + Math.sin((x + offset) * .102 + layer * 1.78) * 6 +
      Math.cos(x * .21 + offset) * 2.8 + noise(x + seed + layer) * 1.8;
  };
  const color = (x: number, y: number) => {
    const d = Math.min(y, 63 - y);
    const edge = Math.min(x, 107 - x);
    if (edge < 2) return edge ? linen : colors[6];
    if (d < 3 || edge < 4) return d === 1 || edge === 2 ? colors[1] : colors[6];
    if (d <= 9) {
      const ring = Math.abs((x + 1) % 10 - 5) + Math.abs(d - 6);
      if (ring === 3) return linen;
      if (ring < 2) return colors[1];
      return ring === 5 && d === 6 ? colors[2] : colors[5];
    }
    if (d <= 11) return d === 10 ? linen : colors[1];
    for (let layer = 3; layer >= 0; layer--) {
      const rise = y - ridge(x, layer);
      if (rise >= 0) {
        if (rise < 1.5 && layer === 0 && y < 27) return linen;
        if (rise < 1 && layer === 2 && x % 6 < 3) return colors[1];
        return colors[3 + layer];
      }
    }
    if (Math.hypot(x - sun, y - horizon) <= 7) return colors[2];
    if (y === 17 && (x > 13 && x < 25 || x > 65 && x < 73) ||
        y === 22 && x > 81 && x < 97 || y === 19 && x > 29 && x < 35) return colors[1];
    return colors[0];
  };
  // Turned maple beam, brass ends and the loops of warp.
  const wood = ["#aa7041", "#ecbc7d", "#e0a160", "#895337"];
  band(c, 15, 13, 370, 13, wood);
  for (const x of [22, 367]) band(c, x, 9, 11, 21, ["#6b4538", "#c38d55", "#875135"]);
  for (let x = 0; x < 108; x++) {
    const left = 38 + x * 3;
    const length = 14 + noise(seed + x) * 7;
    c.fillStyle = x % 6 === 0 ? colors[5] : x % 2 ? "#d3b894" : linen;
    c.fillRect(left, 11, 2.4, 19);
    c.fillRect(left, 220, 2.2, length);
    c.fillStyle = "#8256304d";
    c.fillRect(left, 214, 2.2, 10);
    for (let y = 0; y < 64; y++) {
      const col = Math.floor(x / 18), row = Math.floor(y / 8);
      const at = row * COLUMNS + (row % 2 ? COLUMNS - 1 - col : col);
      const unfilled = at >= stitches.length;
      const missed = stitches[at] === "0" && (x + 2 * y + seed) % 9 < 2;
      const gilded = stitches[at] === "2" && (x + y) % 7 < 2;
      const top = 28 + 3 * y;
      c.fillStyle = gilded ? (y % 2 ? "#ffdd80" : "#edab38") : missed ? linen : color(x, y);
      c.fillRect(left, top, 3, 3);
      if (unfilled) {
        c.fillStyle = "#faf2e2d9";
        c.fillRect(left, top, 3, 3);
      }
      const raised = (x + y) % 2;
      c.fillStyle = raised ? "#fff7da35" : "#301b181f";
      c.fillRect(left, top, raised ? 2.1 : 3, raised ? 3 : 1.3);
    }
  }
  c.fillStyle = "#38261e1e";
  for (let y = 30; y < 220; y += 3) c.fillRect(38, y, 324, .65);
  for (let x = 40; x < 362; x += 3) c.fillRect(x, 28, .6, 192);
  if (stitches.length < 48) {
    const row = Math.floor(stitches.length / COLUMNS);
    c.fillStyle = "#b87a39";
    for (const x of [28, 366]) c.fillRect(x, 29 + row * 24, 6, 22);
  }
}
