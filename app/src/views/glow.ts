import { chargeRange, geometry, offset, type Kind, type Point, type Rush } from "../lib/loom";

const { gold, indigo, teal, red, plum, ice } = geometry;
const tau = Math.PI * 2;
const ink = "#263353";
const shell = "#fffaf0";
const colors: Record<Kind, string> = {
  mite: "#983e39", dart: "#b6412a", split: "#994763", gnat: "#be5d43", shear: "#434068", archer: "#933777",
  shell: "#705041", moth: "#934787", bloom: "#be5719", leech: "#833957", guard: "#773044", brood: "#513757",
  spindle: "#6a3283", scissors: "#a9293a", eclipse: "#372442",
};
type Pen = CanvasRenderingContext2D;
function circle(c: Pen, p: Point, r: number, fill: string, edge?: string, width = 1.5) {
  c.beginPath();
  c.arc(p.x, p.y, r, 0, tau);
  c.fillStyle = fill;
  c.fill();
  if (edge) { c.lineWidth = width; c.strokeStyle = edge; c.stroke(); }
}
function path(c: Pen, points: Point[], stroke: string, width: number, fill?: string) {
  c.beginPath();
  for (const p of points) c.lineTo(p.x, p.y);
  if (fill) {
    c.closePath();
    c.fillStyle = fill;
    c.fill();
  }
  c.strokeStyle = stroke;
  c.lineWidth = width;
  c.stroke();
}
function kite(c: Pen, p: Point, a: number, size: number, fill: string, edge: string, width = 1.4) {
  path(c, [offset(p, a, size), offset(p, a + Math.PI / 2, size * .52),
    offset(p, a + Math.PI, size), offset(p, a - Math.PI / 2, size * .52)], edge, width, fill);
}

// Draw each insect once at high resolution. Keep silhouettes distinct
// without relying on colour, even at the smallest touch viewport.
export function sprite(kind: Kind) {
  const bitmap = document.createElement("canvas");
  bitmap.width = bitmap.height = 96;
  const c = bitmap.getContext("2d")!;
  c.translate(48, 48);
  c.scale(2.5, 2.5);
  c.lineJoin = c.lineCap = "round";
  const origin = { x: 0, y: 0 };
  const color = colors[kind];
  const ring = (n: number, r: number, inner: number) => Array.from({ length: n * 2 }, (_, i) =>
    offset(origin, i * Math.PI / n, i % 2 ? inner : r));
  switch (kind) {
    case "gnat": case "dart":
      path(c, [{ x: 15, y: 0 }, { x: -11, y: -10 }, { x: -6, y: 0 }, { x: -11, y: 10 }], shell, 2, color);
      break;
    case "moth": case "shear": case "scissors":
      for (const side of [-1, 1]) {
        const wing = kind === "moth";
        kite(c, { x: wing ? 0 : 3, y: side * 6 }, side * (wing ? .9 : .44), 12, color, shell);
        circle(c, { x: -8, y: side * 5 }, 4, shell, color, 3);
      }
      break;
    case "bloom": case "spindle": case "eclipse":
      path(c, ring(kind === "bloom" ? 6 : 10, 16, 10), shell, 1.6, color);
      circle(c, origin, 7, color, "#f3b155");
      if (kind === "eclipse") path(c, ring(5, 10, 5), "#fcc482", 1, "#704159");
      break;
    case "shell": case "guard":
      path(c, ring(4, 14, 11), shell, 2, color);
      path(c, ring(4, 9, 6), "#efaf79", 1.5, color);
      if (kind === "guard") {
        c.beginPath();
        c.arc(0, 0, 14, -1.1, 1.1);
        c.lineWidth = 4;
        c.strokeStyle = "#cd761d";
        c.stroke();
      }
      break;
    case "archer": case "split": case "brood":
      path(c, ring(kind === "archer" ? 4 : 3, 14, 8), shell, 2, color);
      for (let i = 0; i < 3; i++) circle(c, offset(origin, i * tau / 3, 6), 2, "#ffcbb7");
      break;
    default:
      for (const side of [-1, 1]) for (const x of [-6, 0, 6]) {
        path(c, [{ x, y: 3 * side }, { x: x - 3, y: 11 * side }], color, 2);
      }
      if (kind === "leech") circle(c, { x: -9, y: 0 }, 6, color, shell);
      circle(c, origin, 9, color, shell, 2);
  }
  circle(c, { x: 2, y: 0 }, 3, shell);
  return bitmap;
}

export function painter() {
  const sprites = new Map<Kind, HTMLCanvasElement>();
  const draw = (canvas: HTMLCanvasElement, g: Rush, still: boolean, intro: boolean) => {
    if (!canvas || canvas.hidden) return;
    const w = canvas.width, h = canvas.height;
    const c = canvas.getContext("2d")!;
    const scale = Math.max(Math.min(w, h) / 520, Math.max(w, h) / 812);
    const width = w / scale, height = h / scale;
    c.setTransform(scale, 0, 0, scale, w / 2, h / 2);
    c.fillStyle = "#f7f2e6";
    c.fillRect(-width / 2, -height / 2, width, height);
    c.lineJoin = c.lineCap = "round";
    const p = g.player;
    c.save();
    const grid = still ? { x: 0, y: 0 } : p;
    c.translate(-grid.x, -grid.y);
    const l = grid.x - width / 2, t = grid.y - height / 2;
    c.beginPath();
    for (let x = Math.ceil(l / 24) * 24; x < l + width; x += 24) {
      c.moveTo(x, t); c.lineTo(x, t + height);
    }
    for (let y = Math.ceil(t / 24) * 24; y < t + height; y += 24) {
      c.moveTo(l, y); c.lineTo(l + width, y);
    }
    c.strokeStyle = "#82623a12";
    c.lineWidth = 1;
    c.stroke();
    for (let x = Math.ceil(l / 96) * 96; x < l + width; x += 96) {
      for (let y = Math.ceil(t / 96) * 96; y < t + height; y += 96) {
        c.fillStyle = "#9a6e3738";
        c.fillRect(x - 3, y - .7, 6, 1.4);
        c.fillRect(x - .7, y - 3, 1.4, 6);
      }
    }
    if (still) c.translate(-p.x, -p.y);
    if (intro) {
      // A sample of a finished crossing behind the starting shuttle.
      for (let i = 0; i < 7; i++) {
        c.beginPath();
        c.moveTo(-width / 2, 46 + i * 6);
        c.bezierCurveTo(-30, 120, 150 + i * 13, -133, -2, -123 + 5 * i);
        c.bezierCurveTo(-155 + i * 10, -105, -108, 132 - i * 10, width / 2, -50 + i * 7);
        c.strokeStyle = [indigo, teal, gold, teal, indigo, gold, teal][i];
        c.lineWidth = i % 2 ? 2.5 : 4;
        c.stroke();
      }
      for (let i = 0; i < 10; i++) kite(c, offset(p, i * 2.4, 138 + i % 3 * 25), .8, 7, gold, shell);
    }
    for (const f of g.fibers) {
      if (f.gift) circle(c, f, 11, "#f8ce63", gold);
      kite(c, f, .94, f.gift ? 9 : 6, f.gift ? ink : "#1d9989", shell);
    }
    for (const h of g.hazards) {
      circle(c, h, h.radius, "#db492a18", red, 1.8);
      circle(c, h, h.radius * Math.max(0, 1 - (h.ends - g.time)), "#c13f3524");
      path(c, [offset(h, .78, -9), offset(h, .78, 9)], red, 2);
      path(c, [offset(h, -.78, -9), offset(h, -.78, 9)], red, 2);
    }
    for (const m of g.mines) {
      kite(c, m, 0, 11, gold, shell);
      kite(c, m, Math.PI / 2, 11, gold, shell);
    }
    if (g.trail.length > 1) {
      path(c, g.trail, shell, 6);
      path(c, g.trail, teal, 3.4);
      circle(c, g.trail[0], 4.5, teal, shell);
    }
    for (const b of g.bugs) {
      const range = chargeRange(b);
      if (range) {
        const lane = [b, offset(b, b.angle, range)];
        path(c, lane, "#c13f3517", 2 * (b.radius + 8));
        c.setLineDash([6, 6]);
        path(c, lane, red, 2);
        c.setLineDash([]);
      }
      let img = sprites.get(b.kind);
      if (!img) { img = sprite(b.kind); sprites.set(b.kind, img); }
      const size = b.radius * 1.85;
      c.save();
      c.translate(b.x, b.y);
      c.rotate(b.angle);
      if (b.flash && !still) c.globalAlpha = .65;
      c.drawImage(img, -size, -size, size * 2, size * 2);
      c.restore();
      const ward = b.kind === "eclipse" && g.ward > g.time;
      if (b.ice || b.stain > 0 || ward) circle(c, b, b.radius + 4, "#ffffff24", ward ? gold : b.ice ? ice : plum, 2.5);
    }
    for (const s of g.shots) {
      if (s.side === "enemy") circle(c, s, 6, red, shell);
      else if (s.side === "needle") {
        path(c, [s, { x: s.x - s.vx / 24, y: s.y - s.vy / 24 }], indigo, 3);
        circle(c, s, 2.8, gold);
      } else {
        circle(c, s, 8, "#faf3c4", plum, 3);
        kite(c, s, still ? 0 : g.time * 8, 12, plum, shell);
      }
    }
    for (const blade of g.wheels()) {
      circle(c, blade, 10, "#c8e3d4", teal, 2);
      kite(c, blade, still ? 0 : g.time * 6, 12, ink, shell);
    }
    for (const m of g.marks) {
      const k = m.left / m.duration;
      if (still && m.radius <= 20 && m.points.length === 1) continue;
      c.globalAlpha = still ? .6 : k;
      if (m.points.length > 1) {
        const enclosed = m.points.length > 4 && m.color !== ice;
        path(c, m.points, m.color, enclosed ? 6 : 3.2, enclosed ? m.color + "52" : undefined);
      } else if (m.radius > 18 || still) {
        circle(c, m.points[0], m.radius * (still ? 1 : 1 - k * .8), m.color + "19", m.color, 3);
      } else {
        for (let i = 0; i < 5; i++) {
          const a = i * tau / 5;
          path(c, [offset(m.points[0], a, 8 + 17 * (1 - k)), offset(m.points[0], a, 3 + 13 * (1 - k))], m.color, 2);
        }
      }
      c.globalAlpha = 1;
    }
    if (g.immune > 0) circle(c, p, 22, "#fffdf7a0", gold, 2);
    if (g.rank("shield") && g.shield === 0) circle(c, p, 25, "#33998112", teal, 2.6);
    for (const q of g.companions()) {
      const r = intro ? 42 : p === q ? 23 : 13;
      kite(c, q, g.facing, r, p === q ? ink : teal, shell, 3);
      kite(c, q, g.facing, r * .57, gold, shell, 1.5);
      circle(c, q, r * .13, shell);
    }
    c.restore();
  };
  return draw;
}
