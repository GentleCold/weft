import { arms } from "./expedition";
import { command, empowered, SELECT, unlocks, type Rush, type Skill } from "./loom";

// Make ordinary inputs. A replay records the resulting decisions, so it
// needs neither an autoplay flag nor a second random stream.
function value(g: Rush, key: Skill) {
  if (key === "double" || key === "rewind" || key === "gravity") return 12;
  if (key === "borrow" || key === "greed" || key === "enduring" || key === "reverse") return -5;
  const next = { ...g.build, [key]: g.rank(key) + 1 };
  const match = arms.some(k => !empowered(g.build, k) && empowered(next, k));
  const defense = key === "shield" || key === "mend" || key === "heart" && g.hp < 4;
  const offense = key === "power" || key === "haste" || key === "needle";
  return (unlocks(g.build, key).length || match ? 9 : 0) +
    (defense ? 5 : offense ? 2 : 0) + (g.rank(key) ? 1 : 0);
}

export function pilot(g: Rush) {
  if (g.routes.length) return SELECT + Number(g.hp >= g.max - 1 && g.rank("shield") > 0);
  if (g.choices.length) {
    const scores = g.choices.map(key => value(g, key));
    return SELECT + scores.indexOf(Math.max(...scores));
  }
  // A slightly varying orbit closes the shuttle's own trail. Break away
  // with a dash only for an imminent hit, then start a new loop.
  let heading = g.time * 2.4 + Math.sin(g.time * .8) * .25;
  const p = g.player;
  const goal = g.cores[0] ?? (g.boss ? g.weak(g.boss) ?? g.boss : g.buildings.find(b => !b.lit));
  if (goal) {
    const dx = goal.x - p.x, dy = goal.y - p.y;
    const r = Math.hypot(dx, dy);
    const radius = g.boss ? 51 : 57;
    heading = Math.atan2(dy, dx) - Math.max(.2, Math.min(2.6, Math.PI / 2 + (radius - r) * .024));
  }
  if (g.dash || g.immune) return command(heading, false);
  const dx = Math.cos(heading) * 14, dy = Math.sin(heading) * 14;
  const near = (x: number, y: number, radius: number) =>
    (x - p.x - dx) ** 2 + (y - p.y - dy) ** 2 < radius ** 2;
  const danger = g.hazards.some(h => h.ends - g.time < .14 && near(h.x, h.y, h.radius)) ||
    g.shots.some(s => s.side === "enemy" && near(s.x + s.vx * .09, s.y + s.vy * .09, 15)) ||
    g.bugs.some(b => near(b.x, b.y, b.radius + 12));
  return command(heading, danger);
}
