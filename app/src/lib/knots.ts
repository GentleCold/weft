export interface Point { x: number; y: number }
export const copy = ({ x, y }: Point) => ({ x, y });
// Round distances so equidistant split enemies keep their spawn order
// across engines with slightly different trigonometric implementations.
export const length = (a: Point, b: Point) => Math.fround(Math.sqrt((b.x - a.x) ** 2 + (b.y - a.y) ** 2));
export const angle = (a: Point, b: Point) => Math.atan2(b.y - a.y, b.x - a.x);
export function offset(p: Point, a: number, d: number) {
  return { x: Math.fround(p.x + Math.cos(a) * d), y: Math.fround(p.y + Math.sin(a) * d) };
}
export function move(p: Point, a: number, d: number) {
  p.x = Math.fround(p.x + Math.cos(a) * d);
  p.y = Math.fround(p.y + Math.sin(a) * d);
}

export function touches(p: Point, start: Point, end: Point, radius: number) {
  const x = p.x - start.x, y = p.y - start.y;
  const dx = end.x - start.x, dy = end.y - start.y;
  const squared = dx * dx + dy * dy;
  const t = squared ? Math.max(0, Math.min(1, (x * dx + y * dy) / squared)) : 0;
  return (x - t * dx) ** 2 + (y - t * dy) ** 2 <= radius * radius;
}

export function inside(p: Point, polygon: Point[]) {
  let hit = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = polygon[i], b = polygon[j];
    if ((a.y > p.y) !== (b.y > p.y) && p.x < (b.x - a.x) * (p.y - a.y) / (b.y - a.y) + a.x) hit = !hit;
  }
  return hit;
}

// Intersect the swept segment, including a dash. Reject backtracking
// and tiny hand tremors. The small closing tolerance helps touch input.
export function loop(trail: Point[], end: Point) {
  const start = trail.at(-1);
  if (!start) return;
  const dx = end.x - start.x, dy = end.y - start.y;
  for (let i = trail.length - 5; i >= 0; i--) {
    const a = trail[i], b = trail[i + 1], sx = b.x - a.x, sy = b.y - a.y;
    const cross = dx * sy - dy * sx;
    const t = ((a.x - start.x) * sy - (a.y - start.y) * sx) / cross;
    const u = ((a.x - start.x) * dy - (a.y - start.y) * dx) / cross;
    const cuts = cross !== 0 && t >= 0 && t <= 1 && u >= 0 && u <= 1;
    if (!cuts && length(a, end) > 10) continue;
    const at = cuts ? { x: start.x + t * dx, y: start.y + t * dy } : a;
    const points = [at, ...trail.slice(i + 1)];
    let twice = 0;
    for (let k = 1; k < points.length - 1; k++) {
      const p = points[k], q = points[k + 1];
      twice += (p.x - at.x) * (q.y - at.y) - (q.x - at.x) * (p.y - at.y);
    }
    if (Math.abs(twice) >= 1600) return { points, area: Math.abs(twice) / 2, turn: Math.sign(twice), index: i };
  }
}

export function crosses(a: Point, b: Point, c: Point, d: Point) {
  const side = (p: Point, q: Point, r: Point) => (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
  return side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0;
}

export interface Knot extends Point { radius: number; turn: number; time: number }

// Use the principal axis, so a diagonal slash behaves like a vertical one.
// Opposite windings meeting at the waist make an eight. A second winding
// around the same center takes priority over size.
export function pattern(points: Point[], area: number, turn: number, time: number, previous?: Knot) {
  let x = 0, y = 0, xx = 0, yy = 0, xy = 0;
  for (const p of points) { x += p.x; y += p.y; }
  x /= points.length;
  y /= points.length;
  for (const p of points) {
    xx += (p.x - x) ** 2;
    yy += (p.y - y) ** 2;
    xy += (p.x - x) * (p.y - y);
  }
  const axis = Math.atan2(2 * xy, xx - yy) / 2;
  const center = { x, y, time, turn, radius: Math.sqrt(area / Math.PI) };
  const slim = Math.hypot(xx - yy, 2 * xy) > .68 * (xx + yy);
  const span = previous ? length(previous, center) / (previous.radius + center.radius) : Infinity;
  const shape = previous && time - previous.time <= 5 && span < .36 ? "rings" :
    previous && time - previous.time <= 5 && previous.turn !== turn && span <= 1.38 ? "eight" :
    slim ? "slash" : area > 10500 ? "wide" : "quick";
  return { center, shape, axis };
}
