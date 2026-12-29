import { isBoss, species, variant, type Kind, type Insect, type Ruler } from "../lib/expedition";
import { chargeRange, geometry, HZ, offset, type Point, type Rush } from "../lib/loom";
import { landscape, landmark } from "./rushArt";

const { gold, indigo, teal, red, plum, ice } = geometry;
const tau = Math.PI * 2;
const ink = "#263353";
const shell = "#fffaf0";
const colors: Record<Insect | Ruler, string> = {
  mite: "#983e39", dart: "#b6412a", split: "#994763", gnat: "#be5d43", shear: "#434068", archer: "#933777",
  shell: "#705041", moth: "#934787", bloom: "#be5719", leech: "#833957", guard: "#773044", brood: "#513757",
  queen: "#803766", phoenix: "#a93c2c", anvil: "#6b3540", siren: "#51438c", nautilus: "#773456",
  glacier: "#443573", bastion: "#853728", oracle: "#973456", widow: "#532542",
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
  const dx = Math.cos(a) * size, dy = Math.sin(a) * size;
  c.beginPath();
  c.moveTo(p.x + dx, p.y + dy);
  c.lineTo(p.x - dy * .52, p.y + dx * .52);
  c.lineTo(p.x - dx, p.y - dy);
  c.lineTo(p.x + dy * .52, p.y - dx * .52);
  c.closePath();
  c.fillStyle = fill;
  c.fill();
  c.lineWidth = width;
  c.strokeStyle = edge;
  c.stroke();
}

// Draw each insect once at high resolution. Keep silhouettes distinct
// without relying on colour, even at the smallest touch viewport.
export function sprite(key: Kind) {
  const kind = species(key);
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
  const trait = variant(key)?.trait;
  const amber = "#ffc261";
  const plate = (d: string, fill: string, stroke = shell, width = 1.5) => {
    const shape = new Path2D(d);
    c.fillStyle = fill;
    c.fill(shape);
    c.lineWidth = width;
    c.strokeStyle = stroke;
    c.stroke(shape);
  };
  // Grow paired features out of the host's back, behind the face and wings.
  const pair = (draw: () => void) => {
    c.save();
    draw();
    c.scale(1, -1);
    draw();
    c.restore();
  };
  if (trait === "armored") {
    pair(() => plate("M-15 0Q-15-17 4-15L10-7 0-1Z", "#d98537", shell, .8));
  } else if (trait === "barbed") {
    pair(() => plate("M-8 1-18-7-9-6-6-17 0-9 6-17 8-5Z", "#cc5c32", shell, 1));
  } else if (trait === "hunter") {
    pair(() => plate("M-2-5 8-12 17-7 8-7 1 0Z", amber, color));
  } else if (trait === "spawn") {
    pair(() => circle(c, { x: -12, y: 6 }, 5, amber, color, 2));
  } else if (trait === "sapper") {
    plate("M-19 0-6-6-6 6Z", amber, color);
  }
  switch (kind) {
    case "queen": case "phoenix": case "siren":
      for (const side of [-1, 1]) for (let i = 0; i < 3; i++) {
        const a = side * ((kind === "phoenix" ? 1 : kind === "queen" ? .35 : 1.8) + i * .63);
        kite(c, offset(origin, a, 9), a, 9, i === 1 ? "#eea646" : color, shell, 1);
      }
      kite(c, origin, 0, 12, color, "#ffda87");
      break;
    case "bastion": case "anvil":
      path(c, ring(kind === "anvil" ? 4 : 8, 16, 12), shell, 2, color);
      for (const y of [-9, 9]) {
        c.fillStyle = color;
        c.fillRect(-12, y - 4, 24, 8);
        c.fillStyle = "#ffd66a";
        c.fillRect(-8, y - 1, 16, 2);
      }
      break;
    case "oracle": case "glacier":
      path(c, ring(kind === "oracle" ? 4 : 6, 18, 7), shell, 1, color);
      path(c, ring(kind === "oracle" ? 4 : 6, 10, 4), "#f4c17b", 1, "#4d4363");
      break;
    case "widow":
      for (let i = 0; i < 8; i++) {
        const a = tau * (i + .5) / 8;
        path(c, [origin, offset(origin, a, 14), offset(origin, a + .25, 17)], color, 2);
      }
      circle(c, origin, 10, color, "#fac185");
      break;
    case "nautilus":
      circle(c, origin, 15, color, shell);
      path(c, Array.from({ length: 48 }, (_, i) => offset(origin, i * .31, i * .28)), "#fbc586", 1.6);
      break;
    case "dart":
      plate("M16 0-9-11-5 0-9 11Z", color);
      plate("M-4-5 8 0-4 5-1 0Z", amber, color);
      break;
    case "gnat": case "moth": case "archer":
      pair(() => {
        if (kind === "moth") {
          plate("M1-1Q-16-1-11-11Q-8-16 5-7L10-3Z", color);
          circle(c, { x: -5, y: -8 }, 2.6, amber);
        } else if (kind === "archer") {
          plate("M-10-14Q3-14 11-2L-4-1Z", color);
          path(c, [{ x: -4, y: -9 }, { x: 1, y: -6 }], amber, 2.5);
        } else plate("M-9-11Q0-14 6-2Q-8-1-9-11Z", color);
      });
      plate("M-11 0Q0-10 13 0Q0 10-11 0Z", color);
      break;
    case "shear": case "scissors":
      pair(() => {
        plate("M-5 0Q5-12 15-8L3 0Z", color);
        circle(c, { x: -6, y: -5 }, 4.6, shell, color, 3.2);
      });
      circle(c, origin, 5.5, color);
      break;
    case "spindle": case "eclipse":
      path(c, ring(10, 16, 10), shell, 1.6, color);
      circle(c, origin, 7, color, "#f3b155");
      if (kind === "eclipse") path(c, ring(5, 10, 5), "#fcc482", 1, "#704159");
      break;
    case "bloom":
      plate("M-13 0Q-7-18 7-10L13 0 7 10Q-7 18-13 0Z", color);
      plate("M-7 0Q-5-11 4-7L7 0 4 7Q-5 11-7 0Z", amber, color);
      break;
    case "shell": case "guard":
      plate("M-12 0-8-10 3-12 12-5V5L3 12-8 10Z", color);
      path(c, [{ x: -5, y: -6 }, { x: -1, y: 0 }, { x: -5, y: 6 }], amber, 2.5);
      if (kind === "guard") {
        c.beginPath();
        c.arc(0, 0, 15, -1.1, 1.1);
        c.lineWidth = 4;
        c.strokeStyle = "#cf731b";
        c.stroke();
      }
      break;
    case "split": case "brood":
      if (kind === "brood") pair(() => circle(c, { x: -7, y: -7 }, 6, color, shell));
      plate("M-12 0Q-12-14 1-11Q10-9 13 0Q10 9 1 11Q-12 14-12 0Z", color);
      pair(() => circle(c, { x: -2, y: -5 }, 2.8, amber));
      circle(c, { x: -7, y: 0 }, 2.3, amber);
      break;
    case "leech":
      circle(c, { x: -9, y: 3 }, 5.5, color, shell);
      circle(c, { x: -3, y: 1 }, 7, color, shell);
      circle(c, { x: 5, y: 0 }, 8, color, shell);
      break;
    case "mite":
      pair(() => {
        for (const x of [-5, 1, 7]) path(c, [{ x, y: 3 }, { x: x - 3, y: 11 }], color, 2.8);
      });
      circle(c, origin, 10, color, shell, 2);
  }
  if (trait === "nurse") {
    circle(c, { x: -6, y: 0 }, 7.5, color);
    c.fillStyle = amber;
    c.fillRect(-12, -2, 12, 4);
    c.fillRect(-8, -6, 4, 12);
  }
  circle(c, { x: isBoss(kind) ? 2 : 5, y: 0 }, 2.7, shell);
  return bitmap;
}

function impact(c: Pen, p: Point, w: number, h: number, blocked: boolean, age: number, still: boolean) {
  const tint = blocked ? teal : red;
  c.save();
  c.translate(p.x, p.y);
  c.globalAlpha = still ? .8 : 1 - age;
  if (!blocked) {
    c.strokeStyle = "#dc44366b";
    c.lineWidth = still ? 8 : 30 * (1 - age);
    c.strokeRect(-w / 2, -h / 2, w, h);
  }
  const radius = still ? 34 : 25 + (blocked ? 36 : 55) * Math.sqrt(age);
  for (let i = 0; i < 6; i++) {
    const a = tau * i / 6;
    if (blocked) {
      c.beginPath();
      c.arc(0, 0, radius, a + .08, a + .87);
      c.strokeStyle = tint;
      c.lineWidth = 4;
      c.stroke();
    } else {
      kite(c, { x: Math.cos(a) * radius, y: Math.sin(a) * radius }, a, 9, red, shell, 2);
    }
  }
  c.restore();
}

// Keep interpolation out of the replay state. Teleports, dashes and new
// objects snap to their destination rather than crossing a danger zone.
function motion() {
  const frames = new WeakMap<Point, { tick: number; x: number; y: number; dx: number; dy: number; pose: Point }>();
  return (point: Point, tick: number, mix: number) => {
    if (mix === 1) return point;
    let frame = frames.get(point);
    if (!frame) {
      frame = { tick, x: point.x, y: point.y, dx: 0, dy: 0, pose: { x: point.x, y: point.y } };
      frames.set(point, frame);
    } else if (frame.tick !== tick) {
      const dx = point.x - frame.x, dy = point.y - frame.y;
      const continuous = frame.tick === tick - 1 && dx * dx + dy * dy < 32 * 32;
      frame.dx = continuous ? dx : 0;
      frame.dy = continuous ? dy : 0;
      frame.x = point.x;
      frame.y = point.y;
      frame.tick = tick;
    }
    frame.pose.x = frame.x - frame.dx * (1 - mix);
    frame.pose.y = frame.y - frame.dy * (1 - mix);
    return frame.pose;
  };
}

function field(c: Pen, g: Rush, p: Point, clock: number, width: number, height: number) {
  if (g.terrain("dusk") && g.light < g.time) {
    const shade = c.createRadialGradient(p.x, p.y, 70, p.x, p.y, 255);
    shade.addColorStop(0, "#28245100");
    shade.addColorStop(1, "#28245191");
    c.fillStyle = shade;
    c.fillRect(p.x - width / 2, p.y - height / 2, width, height);
  }
  if (g.terrain("delta")) {
    const a = g.current;
    for (let i = -2; i <= 2; i++) for (const side of [-1, 1]) {
      const center = offset(p, a, i * 128 + clock * 48 % 128);
      const point = offset(center, a + 1.57, side * 92);
      path(c, [offset(point, a + 2.5, 12), point, offset(point, a - 2.5, 12)], "#328b9e80", 2);
    }
  }
  if (g.terrain("grove")) {
    const vine = g.buildings[0];
    circle(c, vine, 24, "#25a5991a", teal, 1);
    for (let i = 0; i < 5; i++) kite(c, offset(vine, i * tau / 5, 24), i * tau / 5 + 1, 7, teal, shell);
  }
  for (const door of g.doors) {
    circle(c, door, 18, "#92529a22", plum, 2);
    for (let i = 0; i < 4; i++) {
      const a = clock + i * tau / 4;
      kite(c, offset(door, a, 14), a + 1.57, 8, plum, shell);
    }
  }
  for (const q of g.pulls) {
    const r = q.radius * Math.min(1, q.at - g.time);
    circle(c, q, r, "#7467a42c", plum);
    for (let i = 0; i < 8; i++) {
      const a = clock * 4 + tau * i / 8;
      kite(c, offset(q, a, r), a + .95, 7, plum, shell);
    }
  }
  if (g.incident?.kind === "rescue") {
    const q = g.incident.point;
    circle(c, q, 22, shell, gold);
    for (let i = -1; i <= 1; i++) {
      path(c, [{ x: q.x - 10, y: q.y + 6 * i }, { x: q.x + 10, y: q.y + 6 * i }], teal, 3);
      path(c, [{ y: q.y - 10, x: q.x + 6 * i }, { y: q.y + 10, x: q.x + 6 * i }], gold, 2);
    }
  }
}

function warnings(c: Pen, g: Rush, clock: number) {
  for (const web of g.beam ? [...g.webs, g.beam] : g.webs) {
    const line = [web.a, web.b];
    const live = web.armed <= g.time;
    path(c, line, live ? "#bd274346" : "#fffaf0aa", 13);
    if (!live) c.setLineDash([6, 5]);
    path(c, line, red, live ? 4 : 2);
    c.setLineDash([]);
    if (live) path(c, line, "#ffdec2", 1);
  }
  if (g.shadow.length) {
    path(c, g.shadow, "#cb3a474a", 13);
    path(c, g.shadow, "#993b52", 2);
    kite(c, g.shadow.at(-1)!, clock, 14, red, shell);
  }
  for (const core of g.cores) {
    circle(c, core, 15, shell, gold, 2);
    kite(c, core, clock, 13, gold, ink);
    kite(c, core, clock + 1.57, 9, gold, ink);
  }
}

export function painter() {
  const position = motion();
  // Dense waves can leave hundreds of identical pickups on screen.
  const fiber = document.createElement("canvas");
  fiber.width = fiber.height = 48;
  const pen = fiber.getContext("2d")!;
  pen.scale(3, 3);
  pen.lineJoin = "round";
  kite(pen, { x: 8, y: 8 }, .94, 6, "#1d9989", shell);
  const tiles = new Map<string, HTMLCanvasElement>();
  let ground: ReturnType<typeof landscape>, scene = "";
  const sprites = new Map<Kind, HTMLCanvasElement>();
  const draw = (canvas: HTMLCanvasElement, g: Rush, still: boolean, intro: boolean, mix = 1) => {
    if (!canvas || canvas.hidden) return;
    const w = canvas.width, h = canvas.height;
    const c = canvas.getContext("2d")!;
    const scale = Math.max(Math.min(w, h) / 520, Math.max(w, h) / 812);
    const width = w / scale, height = h / scale;
    c.setTransform(scale, 0, 0, scale, w / 2, h / 2);
    c.lineJoin = c.lineCap = "round";
    const p = position(g.player, g.tick, mix);
    const at = Math.max(0, g.time - (1 - mix) / HZ);
    const visible = (v: Point, pad: number) =>
      Math.abs(v.x - p.x) <= width / 2 + pad && Math.abs(v.y - p.y) <= height / 2 + pad;
    const key = g.route.realm + g.seed + "/" + g.act;
    if (scene !== key) {
      scene = key;
      ground = landscape(g.route.realm, g.seed, g.act);
    }
    ground(c, still ? 0 : p.x, still ? 0 : p.y, width, height);
    c.save();
    c.translate(-p.x, -p.y);
    const clock = still ? 0 : at;
    if (!intro) field(c, g, p, clock, width, height);
    const lit = g.buildings.filter(b => b.lit);
    if (lit.length > 1) {
      path(c, lit, "#13786f88", 1.9, lit.length === 3 ? "#30bea41a" : undefined);
    }
    for (const b of g.buildings) {
      if (!visible(b, 36)) continue;
      const key = b.kind + b.lit;
      let tile = tiles.get(key);
      if (!tile) { tile = landmark(b.kind, b.lit); tiles.set(key, tile); }
      c.drawImage(tile, b.x - 34, b.y - 34, 68, 68);
      if (b.lit && !still) for (let i = 0; i < 4; i++) {
        const a = i * tau / 4 + clock;
        kite(c, offset(b, a, 29), a, 4, "#75e6c7", teal, 1);
      }
    }
    if (!still) {
      for (let i = 0; i < 15; i++) {
        const x = p.x + width * (((i * .618 + clock * .017) % 1) - .5);
        const y = p.y + height * (((i * .29 + clock * .038) % 1) - .5);
        c.globalAlpha = .35 + .25 * Math.sin(i + clock * 1.8);
        kite(c, { x, y }, .7 + Math.sin(clock + i), 3.5, "#fff9db", gold, .8);
      }
      c.globalAlpha = 1;
    }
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
      if (!visible(f, 20)) continue;
      const item = f.pull ? position(f, g.tick, mix) : f;
      if (f.gift) {
        circle(c, item, 11, "#f8ce63", gold);
        kite(c, item, .94, 9, ink, shell);
      } else c.drawImage(fiber, item.x - 8, item.y - 8, 16, 16);
    }
    for (const m of g.marks) {
      if (m.points.length === 1 && !visible(m.points[0], m.radius + 26)) continue;
      const k = Math.min(1, (m.left + g.time - at) / m.duration);
      if (still && m.radius <= 20 && m.points.length === 1) continue;
      c.globalAlpha = still ? .6 : k;
      if (m.points.length > 1) {
        const enclosed = m.closed;
        if (enclosed && !still) {
          c.save();
          const pivot = m.points[0];
          c.translate(pivot.x, pivot.y);
          c.scale(.45 + .55 * k, .45 + .55 * k);
          c.translate(-pivot.x, -pivot.y);
        }
        path(c, m.points, m.color, enclosed ? 6 : 3, enclosed ? m.color + "2b" : undefined);
        if (!still && k > .22) {
          if (enclosed) {
            const burst = m.points[0];
            for (let i = 0; i < 14; i++) {
              const a = tau * i / 14;
              const d = (1 - k) * (i % 2 ? 108 : 72);
              path(c, [offset(burst, a, d * .64), offset(burst, a, d)], gold, 1.6);
              kite(c, offset(burst, a, d), a, 5, "#ffec99", gold, .9);
            }
          }
          path(c, m.points, "#fff9cc", 1);
          if (m.points.length === 2) {
            const [a, b] = m.points;
            const progress = 1 - k ** 3;
            const point = { x: a.x + (b.x - a.x) * progress, y: a.y + (b.y - a.y) * progress };
            kite(c, point, Math.atan2(b.y - a.y, b.x - a.x), 9, "#fff9cc", m.color, 1.6);
          }
          if (enclosed) for (let i = 0; i < m.points.length; i += 8) {
            kite(c, m.points[i], k * 4 + i, 8 * k, "#fff2a1", m.color);
          }
        }
        if (enclosed && !still) c.restore();
      } else if (m.radius > 18 || still) {
        circle(c, m.points[0], m.radius * (still ? 1 : 1 - k * .8), m.color + "19", m.color, 3);
      } else {
        const { x, y } = m.points[0];
        c.beginPath();
        for (let i = 0; i < 5; i++) {
          const a = i * tau / 5, dx = Math.cos(a), dy = Math.sin(a);
          c.moveTo(x + dx * (25 - 17 * k), y + dy * (25 - 17 * k));
          c.lineTo(x + dx * (16 - 13 * k), y + dy * (16 - 13 * k));
        }
        c.strokeStyle = m.color;
        c.lineWidth = 2;
        c.stroke();
      }
      c.globalAlpha = 1;
    }
    for (const h of g.hazards) {
      circle(c, h, h.radius, "#db492a18", red, 1.8);
      circle(c, h, h.radius * Math.max(0, 1 - (h.ends - g.time) / h.delay), "#c13f3524");
      path(c, [offset(h, .78, -9), offset(h, .78, 9)], red, 2);
      path(c, [offset(h, -.78, -9), offset(h, -.78, 9)], red, 2);
    }
    for (const m of g.mines) {
      kite(c, m, 0, 11, gold, shell);
      kite(c, m, Math.PI / 2, 11, gold, shell);
    }
    if (g.trail.length > 1) {
      path(c, g.trail, "#25a59936", 12);
      path(c, g.trail, shell, 6);
      const active = g.flames > g.time || g.charge;
      path(c, g.trail, active ? gold : teal, active ? 4.8 : 3.4);
      circle(c, g.trail[0], 4.5, teal, shell);
    }
    if (g.second.length) {
      path(c, g.second, shell, 5);
      path(c, g.second, plum, 2.8);
      kite(c, g.second.at(-1)!, g.facing + Math.PI, 18, plum, shell, 2.5);
    }
    if (!still && g.trail.length > 4) {
      const tip = g.trail[Math.floor((clock * 1.6 % 1) * g.trail.length)];
      kite(c, tip, clock * 2, 6, "#fff3a8", teal);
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
      if (!visible(b, 65)) continue;
      const pos = position(b, g.tick, mix);
      let img = sprites.get(b.kind);
      if (!img) { img = sprite(b.kind); sprites.set(b.kind, img); }
      const hit = still ? 0 : Math.min(1, b.flash * 12);
      const size = b.radius * (1.85 + .32 * hit);
      c.save();
      c.translate(pos.x, pos.y);
      c.rotate(b.angle);
      if (hit) { c.scale(1 - hit * .24, 1); c.globalAlpha = 1 - hit * .28; }
      c.drawImage(img, -size, -size, size * 2, size * 2);
      c.restore();
      const ward = b.elite && g.ward > g.time;
      if (b.special || b.extra) {
        circle(c, pos, b.radius + 5, "#ffffff08", b.special ? gold : plum, 1.8);
        kite(c, offset(pos, -1.57, b.radius + 7), 1.57, 7, b.special ? gold : plum, shell);
      }
      if (b.elite) {
        const core = g.weak(b);
        if (core) {
          path(c, [b, core], gold, 2);
          circle(c, core, 12, "#fff5c3", gold);
          kite(c, core, clock, 9, gold, ink);
        }
        for (let i = 0; i < 6; i++) {
          const a = i * tau / 6 + clock * .64;
          kite(c, offset(pos, a, b.radius + 7), a + 1.57, 5.8, "#ffce69", "#74304a");
        }
      }
      if (b.stun) {
        for (let i = 0; i < 3; i++) kite(c, offset(pos, i * tau / 3 + clock, b.radius + 6), clock, 8, gold, shell);
      }
      if (b.ice || b.stain > 0 || ward) {
        circle(c, pos, b.radius + 4, "#ffffff24", ward ? gold : b.ice ? ice : plum, 2.5);
      }
    }
    for (const s of g.shots) {
      if (s.side === "enemy" || !visible(s, 38)) continue;
      const shot = position(s, g.tick, mix);
      if (s.side === "needle") {
        path(c, [shot, { x: shot.x - s.vx / 24, y: shot.y - s.vy / 24 }], s.stolen ? teal : indigo, s.stolen ? 5 : 3);
        circle(c, shot, s.stolen ? 4 : 2.8, s.stolen ? "#a1ffe3" : gold);
      } else {
        circle(c, shot, 8, "#faf3c4", plum, 3);
        kite(c, shot, clock * 8, 12, plum, shell);
      }
    }
    for (const blade of g.wheels(p, at)) {
      circle(c, blade, 10, "#c8e3d4", teal, 2);
      kite(c, blade, clock * 6, 12, ink, shell);
    }
    if (g.impact && g.time - g.impact.time < .34) {
      impact(c, p, width, height, g.impact.blocked, Math.max(0, at - g.impact.time) / .34, still);
    }
    warnings(c, g, clock);
    for (let i = 0; i < g.grazes; i++) {
      kite(c, offset(p, -2.2 + i * .32, 31), 1.57, 5, gold, shell);
    }
    if (g.chainLeft) {
      c.beginPath();
      c.arc(p.x, p.y, 29, -tau / 4, tau * (g.chainLeft - .25));
      c.strokeStyle = g.chain % 3 === 2 ? gold : teal;
      c.lineWidth = 2;
      c.stroke();
    }
    if (g.time < g.focus) circle(c, p, 42, "#ecc56930", gold);
    // Hostile projectiles stay above friendly effects, with a contrasting core.
    for (const s of g.shots) if (s.side === "enemy") {
      if (!visible(s, 30)) continue;
      const shot = position(s, g.tick, mix);
      const tail = { x: shot.x - s.vx * .1, y: shot.y - s.vy * .1 };
      if (!still) path(c, [shot, tail], "#b1243159", 6);
      circle(c, shot, 6.5, "#ba2632", shell, 1.8);
      circle(c, shot, 2.5, "#ffbe71");
    }
    if (g.immune > 0) {
      circle(c, p, 22, "#fffdf7a0", gold, 2);
      if (!still) for (let i = 0; i < 8; i++) {
        const a = tau * i / 8 + clock * 2;
        kite(c, offset(p, a, 26), a, 4.8, "#ffe683", gold, 1);
      }
    }
    if (g.grace > g.time || g.rank("shield") && g.shield === 0) circle(c, p, 25, "#33998112", teal, 2.6);
    for (const q of g.companions(p, at).reverse()) {
      const r = intro ? 42 : p === q ? 23 : 13;
      if (q === p) {
        for (const side of [-1, 1]) {
          const angle = g.facing + side * 2.25;
          kite(c, offset(q, angle, r * .65), angle, r * .42, teal, shell, 2);
        }
      }
      kite(c, q, g.facing, r, p === q ? ink : teal, shell, 3);
      kite(c, q, g.facing, r * .57, gold, shell, 1.5);
      circle(c, q, r * .13, shell);
    }
    c.restore();
  };
  return draw;
}
