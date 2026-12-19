// Draw the cloth only at crossings. The smaller shuttle canvas can move
// independently of the thousands of threads on the loom.
import { boosted, COLUMNS, goldAt, PICKS, position, type Lane, type Piece, type Round } from "../lib/loom";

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
export function drawCloth(canvas: HTMLCanvasElement, piece: Piece, sample = false) {
  const c = canvas.getContext("2d")!;
  c.setTransform(canvas.width / 400, 0, 0, canvas.height / 252, 0, 0);
  c.clearRect(0, 0, 400, 252);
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
      const unfilled = !sample && at >= stitches.length;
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
  if (!sample && stitches.length < PICKS) {
    const row = Math.floor(stitches.length / COLUMNS);
    c.fillStyle = "#b87a39";
    for (const x of [28, 366]) c.fillRect(x, 29 + row * 24, 6, 22);
  }
}

const track = (lane: Lane) => lane ? 95 : 39;
const column = (i: number, reverse: boolean) => 200 + (reverse ? -1 : 1) * (i - 3.5) * 48;

function diamond(c: Brush, x: number, y: number, color: string, size: number) {
  c.fillStyle = color;
  c.beginPath();
  c.moveTo(x, y - size);
  c.lineTo(x + size, y);
  c.lineTo(x, y + size);
  c.lineTo(x - size, y);
  c.fill();
}

// Four pointed thread loop, distinct from a diamond even in forced colours.
function star(c: Brush, x: number, y: number, edge: string, core: string) {
  c.save();
  c.translate(x, y);
  c.fillStyle = core;
  c.strokeStyle = edge;
  c.lineWidth = 2.4;
  c.beginPath();
  c.moveTo(0, -13);
  for (let i = 0; i < 4; i++) {
    c.quadraticCurveTo(2, -2, 13, 0);
    c.rotate(Math.PI / 2);
  }
  c.fill();
  c.stroke();
  c.restore();
}

export function drawTrack(canvas: HTMLCanvasElement, round: Round, path: Lane[], lift: number, forced: boolean) {
  const c = canvas.getContext("2d")!;
  c.setTransform(canvas.width / 400, 0, 0, canvas.height / 134, 0, 0);
  c.clearRect(0, 0, 400, 134);
  const { row, passed, step } = position(round);
  const reverse = !!(row % 2);
  const x = (i: number) => column(i, reverse);
  const ink = forced ? "CanvasText" : "#353f67";
  const paper = forced ? "Canvas" : "#fffdf8";
  const gold = forced ? "Highlight" : "#e4a344";
  const thread = forced ? ink : "#237c76";
  const amber = forced ? ink : "#98520d";
  const fast = boosted(round);
  const knot = forced ? ink : "#bb5334";
  c.lineCap = "round";
  for (const y of [39, 95]) {
    c.fillStyle = forced ? ink : "#cfc7ba";
    c.fillRect(18, y - .8, 364, 1.6);
  }
  c.lineWidth = 3;
  c.strokeStyle = fast ? amber : thread;
  c.beginPath();
  const at = row * COLUMNS;
  const taken = (idx: number): Lane => round.stitches[idx] === "1" ? path[idx] : path[idx] ? 0 : 1;
  let y = at ? track(taken(at - 1)) : track(0);
  c.moveTo(x(0), y);
  for (let i = 0; i <= passed; i++) {
    const next = i < passed ? track(taken(at + i)) : lift;
    const end = x(i < passed ? i + 1 : step);
    const bend = (x(i) + end) / 2;
    c.bezierCurveTo(bend, y, bend, next, end, next);
    y = next;
  }
  c.stroke();
  for (let i = 0; i < COLUMNS; i++) {
    const cx = x(i + 1), lane = path[at + i], cy = track(lane);
    if (i < passed) {
      const stitch = round.stitches[at + i];
      diamond(c, cx, stitch === "1" ? cy : 134 - cy, stitch === "2" ? gold : stitch === "1" ? thread : knot, 5);
      continue;
    }
    const bonus = round.rush && goldAt(at + i);
    if (i === passed) {
      const chasing = bonus && round.lane !== lane;
      c.strokeStyle = chasing ? amber : thread;
      c.lineWidth = 1.6;
      c.beginPath();
      c.arc(cx, chasing ? 134 - cy : cy, 16.5, 0, 2 * Math.PI);
      c.stroke();
    }
    diamond(c, cx, cy, thread, 11);
    diamond(c, cx, cy, paper, 4);
    if (bonus) {
      star(c, cx, 134 - cy, amber, forced ? paper : "#ffd569");
      continue;
    }
    c.save();
    c.translate(cx, 134 - cy);
    c.rotate(Math.PI / 4);
    c.fillStyle = paper;
    c.fillRect(-8, -8, 16, 16);
    c.strokeStyle = knot;
    c.lineWidth = 4.4;
    c.beginPath();
    c.moveTo(-8, 0); c.lineTo(8, 0);
    c.moveTo(0, -8); c.lineTo(0, 8);
    c.stroke();
    c.restore();
  }
  c.translate(x(step), lift);
  if (reverse) c.scale(-1, 1);
  if (fast) {
    c.strokeStyle = gold;
    c.lineWidth = 2.5;
    c.beginPath();
    for (const y of [-5, 5]) {
      c.moveTo(-22, y);
      c.lineTo(-34, y);
    }
    c.stroke();
  }
  c.fillStyle = fast ? amber : ink;
  c.strokeStyle = paper;
  c.lineWidth = 2;
  c.beginPath();
  c.moveTo(22, 0);
  c.quadraticCurveTo(4, -20, -19, -7);
  c.lineTo(-14, 0);
  c.lineTo(-19, 7);
  c.quadraticCurveTo(4, 20, 22, 0);
  c.closePath();
  c.stroke();
  c.fill();
  band(c, -10, -5, 18, 10, [gold, "#ffe9a8", gold]);
  c.fillStyle = ink;
  for (let k = -6; k < 6; k += 4) c.fillRect(k, -5, 1, 10);
}
