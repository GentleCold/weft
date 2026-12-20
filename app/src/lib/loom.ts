import {
  arms, arsenal, crossroads, isBoss, realms, rulers, shrines, species, variant, variants,
  type Dye, type Insect, type Kind, type Realm, type Route, type Ruler, type Shrine, type Weapon,
} from "./expedition";

// Weave Rush. Only this simulation owns the clock and random stream.
// One fixed step per input makes pausing independent of paint frequency.
export const HZ = 30;
export const FINAL = 210;
export const LIMIT = 270;
export const KEEP = 24;
export const core = [
  "needle", "wheel", "bolt", "mine", "grid", "return", "twin", "frost", "pulse", "dye",
  "power", "haste", "pierce", "scope", "crit", "magnet", "step", "heart", "mend", "shield",
  "silk", "knot", "echo", "dash",
] as const;
export const skills = [...core, ...arms];
export type Skill = typeof skills[number];
export const weapons = new Set<Skill>([...core.slice(0, 9), ...arms]);
export const weapon = (key: Skill) => arsenal.get(key as Weapon);
export const pairs = {
  arc: ["needle", "bolt"], satellites: ["wheel", "twin"], lattice: ["grid", "mine"],
  seam: ["return", "silk"], shatter: ["frost", "pulse"], plague: ["dye", "pierce"],
  tempest: ["bolt", "frost"], forge: ["crit", "power"], wake: ["dash", "mine"],
  shelter: ["shield", "heart"], feast: ["mend", "knot"], rift: ["grid", "scope"],
  harvest: ["magnet", "haste"], prism: ["twin", "needle"], razor: ["wheel", "step"],
  thunder: ["echo", "bolt"], blizzard: ["frost", "wheel"], rebound: ["return", "pierce"],
  halo: ["pulse", "shield"], snare: ["dye", "silk"], crossfire: ["dash", "grid"],
  bloom: ["knot", "mine"], mirror: ["echo", "return"], blossom: ["haste", "pulse"],
} as const satisfies Record<string, readonly [Skill, Skill]>;
export type Bond = keyof typeof pairs;
export const bonds = Object.keys(pairs) as Bond[];
export type Build = Partial<Record<Skill, number>>;
export const rank = (build: Build, skill: Skill) => build[skill] ?? 0;
export function empowered(build: Build, key: Skill) {
  const spec = weapon(key);
  return !!spec && !!build[key] && !!build[spec.catalyst] && rank(build, key) + rank(build, spec.catalyst) >= 3;
}
export function linked(build: Build, bond: Bond) {
  const [a, b] = pairs[bond].map(key => rank(build, key));
  return a > 0 && b > 0 && a + b >= 3;
}
export function unlocks(build: Build, skill: Skill) {
  const next = { ...build, [skill]: rank(build, skill) + 1 };
  return bonds.filter(b => !linked(build, b) && linked(next, b));
}

// Health, speed and contact radius in world units.
const stats: Record<Insect | Ruler, [number, number, number]> = {
  mite: [9, 51, 9], dart: [14, 54, 10], split: [23, 45, 13], gnat: [4, 95, 6],
  shear: [18, 71, 11], archer: [15, 52, 10], shell: [58, 36, 16], moth: [16, 83, 10],
  bloom: [24, 46, 12], leech: [13, 99, 8], guard: [32, 63, 13], brood: [38, 35, 14],
  spindle: [460, 63, 23], queen: [485, 66, 24], anvil: [540, 56, 27], phoenix: [420, 86, 24],
  siren: [450, 82, 23], nautilus: [510, 65, 26], scissors: [470, 72, 25], glacier: [520, 61, 25],
  bastion: [530, 58, 26], oracle: [440, 86, 22], eclipse: [480, 90, 28], widow: [460, 69, 25],
};
const waves = [0, 25, 55, 80, 110, 145, 180, FINAL];
const groups: Insect[][] = [
  ["mite", "mite", "dart"], ["mite", "split", "moth", "mite"],
  ["mite", "dart", "shear", "shell"], ["archer", "mite", "split", "gnat", "moth"],
  ["shell", "bloom", "shear", "leech", "mite"], ["guard", "dart", "brood", "archer", "moth"],
  ["brood", "guard", "leech", "bloom", "split", "shear"], ["dart", "mite", "gnat", "moth"],
];
function wave(at: number) {
  return waves.filter(start => at >= start).length - 1;
}
export interface Point { x: number; y: number }
interface Bug extends Point {
  id: number; kind: Kind; hp: number; max: number; radius: number; elite: boolean; armor: boolean;
  angle: number; timer: number; flash: number; ice: number; stain: number; bite: number;
}
const windup = Math.floor(.62 * HZ);
const chargeSteps = 16;
const charges = (b: Bug) => species(b.kind) === "dart" || b.kind === "scissors" || b.kind === "eclipse" ||
  b.kind === "phoenix" || b.kind === "anvil";
const chargeSpeed = (b: Bug) => b.elite ? 465 : 380;

// Timers count whole simulation steps. The warning marks the full
// unobstructed path, even if a slow effect wears off during the charge.
export function chargeRange(b: Bug) {
  return charges(b) && b.timer > 0 && b.timer <= windup ? chargeSpeed(b) * chargeSteps / HZ : 0;
}

interface Shot extends Point {
  side: "enemy" | "needle" | "return"; vx: number; vy: number; left: number; strength: number;
  hits: number; returning?: boolean; hit: Set<number>;
}
interface Fiber extends Point { value: number; pull: boolean; gift: boolean }
interface Mark { closed: boolean; points: Point[]; color: string; left: number; duration: number; radius: number }
interface Stitch extends Point { time: number }
interface Building extends Point { kind: Shrine; lit: boolean }
const encounters = [55, 130, FINAL];
const deadlines = [95, 172, LIMIT];
export interface Piece { seed: number; picks: number[]; yarns: number[]; points: number }
// Only permanent rewards cross an endless gate. Starting a fresh board
// here bounds both replay cost and save size independently of run length.
interface Gate extends Piece {
  act: number; tick: number; route: Route; recent: Realm[]; build: Build; color: number;
  hp: number; xp: number; kills: number; loops: number; captured: number; spools: number; rerolls: number;
}
export const geometry = {
  indigo: "#37477d", gold: "#c57614", teal: "#098676", red: "#c13f35", ice: "#2584bb", plum: "#92529a",
};
const { gold, teal, red, ice, plum } = geometry;
export const pigments: Record<Dye, string> = {
  rime: ice, cinder: gold, tide: teal, blight: plum, volt: "#4368c3", quartz: "#b76494",
};
const TAU = Math.PI * 2;
const copy = ({ x, y }: Point) => ({ x, y });
// Round distances so equidistant split enemies keep their spawn order
// across engines with slightly different trigonometric implementations.
const length = (a: Point, b: Point) => Math.fround(Math.sqrt((b.x - a.x) ** 2 + (b.y - a.y) ** 2));
const angle = (a: Point, b: Point) => Math.atan2(b.y - a.y, b.x - a.x);
export function offset(p: Point, a: number, d: number) {
  return { x: Math.fround(p.x + Math.cos(a) * d), y: Math.fround(p.y + Math.sin(a) * d) };
}
function move(p: Point, a: number, d: number) {
  p.x = Math.fround(p.x + Math.cos(a) * d);
  p.y = Math.fround(p.y + Math.sin(a) * d);
}

function touches(p: Point, start: Point, end: Point, radius: number) {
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
    if (Math.abs(twice) >= 1600) return { points, area: Math.abs(twice) / 2 };
  }
}

export class Rush {
  seed: number;
  private random: number;
  private serial = 0;
  tick = 0;
  player = { x: 0, y: 0 };
  facing = -Math.PI / 2;
  hp = 8;
  immune = 0;
  dash = 0;
  shield = 0;
  kills = 0;
  loops = 0;
  combo = 0;
  points = 0;
  xp = 0;
  level = 1;
  rerolls = 3;
  won = false;
  build: Build = { needle: 1 };
  active = new Set<Bond>();
  choices: Skill[] = [];
  routes: Route[] = [];
  route: Route;
  visited: Realm[];
  buildings: Building[] = [];
  captured = 0;
  private weaveAt = 0;
  private forgeUntil = 0;
  private volley = 0;
  private sigils: { at: number; point: Point; power: number }[] = [];
  private equipped: Weapon[] = [];
  private spools = 0;
  bugs: Bug[] = [];
  shots: Shot[] = [];
  fibers: Fiber[] = [];
  mines: Stitch[] = [];
  trail: Stitch[] = [];
  marks: Mark[] = [];
  hazards: (Point & { ends: number; radius: number; delay: number })[] = [];
  phase = 0;
  ward = 0;
  private trapAt = 16;
  picks: number[] = [];
  yarns: number[] = [];
  event = "";
  until = 0;
  private next: Build = {};
  private spawnAt = 0;
  private lastLoop = 0;
  chain = 0;
  private area = 0;
  private color = 0;
  private vacuum = 0;
  private echoes: { at: number; points: Point[]; strength: number }[] = [];

  checkpoint?: Gate;
  impact?: { time: number; blocked: boolean };

  constructor(seed: number, gate?: Gate) {
    this.seed = this.random = seed;
    if (gate) {
      this.checkpoint = gate;
      this.random = (seed ^ Math.imul(gate.act, 0x9e3779b1)) >>> 0;
      this.tick = gate.tick;
      this.route = gate.route;
      this.visited = gate.recent;
      this.build = { ...gate.build };
      this.level = 0;
      for (const skill of Object.keys(this.build) as Skill[]) {
        this.level += this.rank(skill);
        if (weapon(skill)) this.equipped.push(skill as Weapon);
      }
      for (const key of bonds) if (linked(this.build, key)) this.active.add(key);
      this.hp = gate.hp;
      this.xp = gate.xp;
      this.points = gate.points;
      this.loops = gate.loops;
      this.captured = gate.captured;
      this.kills = gate.kills;
      this.rerolls = gate.rerolls;
      this.spools = gate.spools;
      this.picks = [...gate.picks];
      this.yarns = [...gate.yarns];
      this.color = gate.color;
      this.trapAt = this.time + 4;
      this.immune = 1.5;
      this.place();
      this.signal("arrival");
      return;
    }
    this.route = crossroads([], () => this.roll())[0];
    this.visited = [this.route.realm];
    this.place();
    for (let i = 0; i < 6; i++) this.spawn("mite", offset(this.player, i * TAU / 6, 96 + 25 * i));
  }
  get time() { return this.tick / HZ; }
  get boss() {
    for (let i = this.bugs.length - 1; i >= 0; i--) if (this.bugs[i].elite) return this.bugs[i];
  }
  get max() { return 8 + 2 * this.rank("heart"); }
  get goal() { return 2 + Math.ceil(this.level ** 1.45 * 1.22); }
  get held() { return skills.filter(s => weapons.has(s) && this.rank(s)).length; }
  get cooldown() { return 3.2 - .48 * this.rank("dash"); }
  get act() { return this.checkpoint?.act ?? this.visited.length - 1; }
  get depth() { return Math.max(0, this.act - 2); }
  get encounter() {
    return this.checkpoint ? this.checkpoint.tick + HZ * Math.max(18, 34 - 2 * this.depth) : encounters[this.act] * HZ;
  }
  get deadlineTick() {
    return this.checkpoint ? this.encounter + HZ * Math.max(32, 54 - this.depth * 2) : deadlines[this.act] * HZ;
  }
  get canFinish() { return this.act >= 2 && !!this.routes.length; }
  get choosing() { return !!(this.routes.length || this.choices.length); }
  get done() { return this.won || this.hp <= 0 || this.tick >= this.deadlineTick && !this.routes.length; }
  rank(key: Skill) { return rank(this.build, key); }
  has(bond: Bond) { return this.active.has(bond); }
  private roll() {
    this.random = (Math.imul(this.random, 1664525) + 1013904223) >>> 0;
    return this.random / 4294967296;
  }
  private offer() {
    const full = this.held >= 6;
    const pool = skills.filter(s => this.rank(s) < 3 && !this.choices.includes(s) &&
      (!full || !weapons.has(s) || this.rank(s)));
    const result: Skill[] = [];
    const take = (options: Skill[]) => {
      if (options.length) {
        const card = options[Math.floor(this.roll() * options.length)];
        result.push(card);
        pool.splice(pool.indexOf(card), 1);
      }
    };
    // Leave room for growth and passives even with a large weapon pool.
    const links = pool.filter(s => unlocks(this.build, s).length ||
      this.equipped.some(k => weapon(k)?.catalyst === s && !empowered(this.build, k)));
    take(links.length && this.roll() < .63 ? links : pool.filter(s => this.rank(s)));
    const fresh = pool.filter(s => !this.rank(s) && weapons.has(s));
    const classic = fresh.filter(s => !weapon(s));
    take(classic.length && this.roll() < .42 ? classic : fresh);
    take(pool.filter(s => !weapons.has(s)));
    while (result.length < 3 && pool.length) take(pool);
    for (let i = result.length - 1; i > 0; i--) {
      const j = Math.floor(this.roll() * (i + 1));
      [result[i], result[j]] = [result[j], result[i]];
    }
    this.choices = result;
  }
  redraw() {
    if (!this.rerolls || !this.choices.length) return;
    this.rerolls--;
    this.offer();
  }
  choose(index: number) {
    if (this.routes.length) {
      if (index === 2 && this.canFinish) {
        this.routes = [];
        this.won = true;
        return;
      }
      const route = this.routes[index];
      if (!route) return;
      if (this.act >= 2) {
        // Loot within pickup range was already credited on the killing tick.
        const gifts = this.fibers.filter(f => f.gift).length;
        const gate: Gate = {
          ...this.piece(), act: this.act + 1, tick: this.tick, route, recent: [...this.visited.slice(-2), route.realm],
          build: { ...this.build }, color: this.color,
          hp: Math.min(this.max, this.hp + gifts + (route.peril ? 0 : 2)),
          xp: this.xp + this.fibers.reduce((sum, f) => sum + f.value, 0),
          kills: this.kills, loops: this.loops, captured: this.captured,
          spools: this.spools + Number(route.peril), rerolls: this.rerolls + (route.peril ? 2 : 0),
        };
        Object.assign(this, new Rush(this.seed, gate));
        return;
      }
      this.route = route;
      this.visited.push(route.realm);
      this.routes = [];
      this.place();
      this.immune = Math.max(this.immune, 1.5);
      this.bugs = [];
      this.shots = [];
      this.hazards = [];
      this.mines = [];
      this.trail = [];
      this.marks = [];
      this.echoes = [];
      this.sigils = [];
      this.vacuum = Math.max(this.vacuum, this.time + 1);
      this.trapAt = this.time + 6;
      this.volley = 0;
      this.chain = 0;
      if (route.peril) {
        this.spools++;
        this.rerolls += 2;
      } else this.heal(2);
      this.signal("arrival");
      return;
    }
    const card = this.choices[index];
    if (!card) return;
    if (!this.rank(card) && weapon(card)) this.equipped.push(card as Weapon);
    this.build[card] = this.rank(card) + 1;
    this.color = skills.indexOf(card) % 6;
    if (card === "heart") this.heal(2);
    if (card === "shield") this.shield = 0;
    this.choices = [];
    for (const key of bonds) if (linked(this.build, key)) this.active.add(key);
  }
  piece(): Piece {
    return { seed: this.seed, picks: [...this.picks], yarns: [...this.yarns], points: this.points };
  }
  private heal(n: number) { if (this.hp > 0) this.hp = Math.min(this.max, this.hp + n); }
  private signal(event: string) {
    this.event = event;
    this.until = this.time + 1.45;
  }
  private mark(points: Point[], color: string, radius = 0, duration = .24) {
    if (this.marks.length < 96) {
      const closed = points.length > 3 && points[0] === points.at(-1);
      this.marks.push({ closed, points: points.map(copy), color, radius, duration, left: duration });
    }
  }
  private spawn(kind: Kind, p: Point) {
    const [health, , radius] = stats[species(kind)];
    const elite = isBoss(kind);
    if (!elite && this.bugs.length >= 108) return;
    const bossScale = this.depth ? 8.75 + this.depth * (1.7 + this.depth * .18) : [1, 3.4, 8.75][this.act];
    const scale = elite ? bossScale : (1 + this.time / 70) * (variant(kind) ? 1.22 : 1);
    const hp = Math.round(health * scale * (this.route.peril ? 1.23 : 1));
    this.bugs.push({ ...copy(p), id: ++this.serial, kind, radius, elite, hp, max: hp,
      armor: variant(kind)?.trait === "armored", angle: this.roll() * TAU,
      timer: Math.ceil((1 + this.roll() * 1.7) * HZ), flash: 0, ice: 0, bite: 0, stain: 0 });
  }
  private waves() {
    const phase = wave(this.time);
    const group = groups[this.depth ? 4 + this.depth % 4 : phase];
    if (this.time >= this.spawnAt) {
      const locals = variants.filter(v => v.realm === this.route.realm);
      const kind = this.time >= 12 && this.roll() < (this.route.peril ? .55 : .34) ?
        locals[Math.floor(this.roll() * locals.length)].key : group[Math.floor(this.roll() * group.length)];
      this.spawn(kind, offset(this.player, this.roll() * TAU, 285 + this.roll() * 48));
      this.spawnAt = this.time + Math.max(.125, .69 / (1 + this.time / 49));
    }
    // A closing circle has a deliberate escape gap.
    const interval = this.depth ? Math.max(12, 26 - this.depth) : 20;
    const elapsed = this.tick - (this.checkpoint?.tick ?? 0);
    if ((this.time < FINAL || this.depth) && elapsed % (interval * HZ) === 0) {
      const gap = this.roll() * TAU;
      const n = 10 + phase * 2;
      for (let i = 1; i < n - 1; i++) this.spawn(i % 3 ? "mite" : "gnat", offset(this.player, gap + TAU * i / n, 246));
      this.signal("ring");
    }
    if (this.tick === this.encounter) {
      this.spawn(this.route.ruler, offset(this.player, this.facing + Math.PI, 218));
      this.signal("boss");
    }
  }
  private place() {
    const start = this.roll() * TAU;
    const pool = shrines.filter(s => s !== this.route.shrine);
    this.buildings = [0, 1, 2].map(i => ({
      ...offset(this.player, start + i * TAU / 3, 117 + this.roll() * 48),
      kind: i ? pool.splice(Math.floor(this.roll() * pool.length), 1)[0] : this.route.shrine,
      lit: false,
    }));
  }
  private kindle(site: Building) {
    site.lit = true;
    this.captured++;
    this.points += 180;
    this.mark([site], teal, 78, .56);
    switch (site.kind) {
      case "well": this.heal(2); break;
      case "forge": this.forgeUntil = this.time + 24; break;
      case "bell": this.vacuum = this.time + 3; this.shots = this.shots.filter(s => s.side !== "enemy"); break;
      case "gate": this.dash = 0; this.immune = Math.max(this.immune, 4); break;
      case "vault": this.rerolls++; this.xp += Math.ceil(this.goal / 2); break;
    }
    this.signal(site.kind);
  }
  private network() {
    // Unlit landmarks reappear down the road when left far behind.
    for (const site of this.buildings) {
      if (site.lit || length(site, this.player) < 485) continue;
      const base = this.facing + (this.roll() - .5) * 2;
      for (const turn of [0, .6, -.6]) {
        const candidate = offset(this.player, base + turn, 214);
        if (this.buildings.every(s => length(s, candidate) > 96)) {
          Object.assign(site, candidate);
          break;
        }
      }
    }
    if (this.weaveAt > this.time) return;
    this.weaveAt = this.time + 1.4;
    const sites = this.buildings.filter(s => s.lit);
    for (const site of sites) {
      if (site.kind === "tower") this.lightning(site, 4, 33);
    }
    for (let i = 0; i < sites.length; i++) for (let j = i + 1; j < sites.length; j++) {
      const a = sites[i], b = sites[j];
      this.mark([a, b], teal, 0, .45);
      for (const bug of this.bugs) if (touches(bug, a, b, 15 + bug.radius)) this.hit(bug, 62);
    }
    if (sites.length === 3) {
      for (const b of this.bugs) if (inside(b, sites)) this.hit(b, 42, true);
    }
  }
  private ring(p: Point, count: number, direction: number) {
    for (let k = 0; k < count; k++) this.fire(p, direction + TAU * k / count, "enemy");
  }
  private trap(p: Point, radius: number, delay: number) {
    if (this.hazards.length < 14) this.hazards.push({ ...copy(p), radius, ends: this.time + delay, delay });
  }
  private barrage(kind: Ruler, origin: Point, a: number) {
    const p = this.player;
    const t = this.volley++ * .63;
    const fan = (at: Point, center: number, n: number, arc: number) => {
      for (let i = -n; i <= n; i++) this.fire(at, center + arc * i / n, "enemy");
    };
    switch (kind) {
      case "spindle":
        for (let i = 0; i < 3; i++) fan(origin, t + i * TAU / 3, 1, .26);
        break;
      case "queen":
        this.ring(origin, 6, t);
        for (const side of [-1, 1]) this.spawn("moth", offset(origin, a + side * 1.5, 40));
        break;
      case "anvil":
        for (let i = -1; i <= 1; i++) this.trap(offset(p, a + Math.PI / 2, 101 * i), 54, 1.05);
        break;
      case "phoenix":
        for (const side of [-1, 1]) fan(origin, a + side * 1.18, 3, .86);
        break;
      case "siren":
        for (let i = -3; i <= 3; i++) {
          if (i !== this.volley % 5 - 2) this.fire(offset(origin, a + Math.PI / 2, i * 44), a, "enemy");
        }
        break;
      case "nautilus":
        this.ring(origin, 7, t);
        this.ring(origin, 7, -t + .45);
        break;
      case "scissors":
        for (let i = 0; i < 4; i++) fan(origin, a + Math.PI * i / 2, 1, .2);
        break;
      case "glacier":
        for (let i = 0; i < 6; i++) this.trap(offset(p, t + i * TAU / 6, 104), 48, 1 + .12 * i);
        break;
      case "bastion":
        this.spawn("guard", offset(origin, a + Math.PI, 40));
        fan(origin, a, 4, .98);
        break;
      case "oracle":
        for (let i = 0; i < 4; i++) this.trap(offset(p, this.facing, i * 67), 44, .85 + i * .2);
        break;
      case "eclipse":
        this.ring(origin, 12, a);
        for (let k = 0; k < 3; k++) this.spawn("gnat", offset(origin, k * TAU / 3, 22));
        break;
      case "widow":
        for (const side of [-1, 1]) this.spawn("shear", offset(origin, a + side, 28));
        for (const s of this.trail.filter((_, i) => i % 28 === 0)) this.trap(s, 36, 1.04);
        break;
    }
  }
  // A warning stays at its original world position. The attack lands
  // once, so a clean sidestep or a timed dash always clears it.
  private hazardsStep() {
    if (this.time >= this.trapAt) {
      this.trapAt = this.time + (this.time < FINAL ? 7 - this.time / 46 : 2.25 - this.phase * .32);
      const p = this.player;
      const r = Math.min(92, 50 + this.time * .1);
      const delay = Math.max(.62, 1.1 - this.time * .0011);
      this.trap(p, r, delay);
      if (this.time >= 65) {
        const a = this.facing + Math.sin(this.tick) * .3;
        this.trap(offset(p, a, 141), r * .88, delay);
        if (this.time >= 145) this.trap(offset(p, a + Math.PI, 111), r * .76, delay);
      }
    }
    for (const h of this.hazards) if (this.time >= h.ends) {
      if (length(h, this.player) < h.radius) this.hurt();
      this.mark([h], red, h.radius);
    }
    this.hazards = this.hazards.filter(h => this.time < h.ends);
  }
  private hurt() {
    if (this.immune > 0) return;
    const block = this.rank("shield") && this.shield <= 0;
    if (block) {
      this.shield = 21 - this.rank("shield") * 3;
      if (this.has("shelter")) this.heal(1);
      if (this.has("halo")) this.burst(this.player, 138, 52);
    } else {
      this.hp = Math.max(0, this.hp - 1);
      this.combo = this.chain = 0;
    }
    this.immune = 1.12;
    this.impact = { time: this.time, blocked: !!block };
    this.signal(block ? "block" : "hurt");
  }
  private hit(bug: Bug, power: number, freeze = false, radial = false) {
    if (bug.hp <= 0 || bug.elite && this.ward > this.time) return;
    let amount = power * (1 + this.rank("power") * .2);
    if (this.roll() < this.rank("crit") * .12) amount *= this.has("forge") ? 3.5 : 2;
    amount *= 1 + this.spools * .14;
    if (this.time < this.forgeUntil) amount *= 1.4;
    if (radial && bug.ice > 0 && this.has("shatter")) amount *= 2.5;
    if (bug.armor) { amount *= .22; bug.armor = false; }
    if (species(bug.kind) === "shell" && length(bug, this.player) > 85 && !bug.ice) amount *= .5;
    if (species(bug.kind) === "guard" && Math.cos(angle(bug, this.player) - bug.angle) > .45) amount *= .35;
    if (freeze) bug.ice = bug.elite ? .55 : 1.5;
    if (this.rank("dye")) bug.stain = 2;
    this.damage(bug, amount);
    bug.flash = .1;
  }
  private damage(bug: Bug, amount: number) {
    bug.hp -= amount;
    if (!bug.elite || this.act < 2 || this.phase >= 2) return;
    const threshold = bug.max * (2 - this.phase) / 3;
    if (bug.hp <= threshold) {
      bug.hp = threshold;
      this.phase++;
      this.ward = this.time + 3.5;
      this.trapAt = this.time;
      this.signal("ward");
      for (let i = 0; i < 12; i++) this.fire(bug, i * TAU / 12, "enemy");
    }
  }
  private burst(p: Point, radius: number, power: number, freeze = false) {
    this.mark([p], freeze ? ice : gold, radius, .32);
    for (const b of this.bugs) if (length(b, p) < radius + b.radius) {
      this.hit(b, power, freeze, true);
    }
  }
  private lightning(start: Point, count: number, power: number) {
    const path = [start];
    for (let i = 0; i < count; i++) {
      const b = this.nearest(path[i], i ? 118 : 276, path);
      if (!b) break;
      this.hit(b, power, this.has("tempest"));
      path.push(b);
    }
    if (path.length > 1) this.mark(path, ice);
  }
  private nearest(p: Point, limit: number, skip: Point[] = []) {
    let best: Bug | undefined;
    for (const b of this.bugs) {
      if (b.hp <= 0) continue;
      const d = length(p, b);
      if (d < limit && !skip.includes(b)) { best = b; limit = d; }
    }
    return best;
  }
  private fire(p: Point, a: number, side: Shot["side"], power = 1) {
    if (this.shots.length >= 160) return;
    const speed = side === "enemy" ? 119 + Math.min(76, this.depth * 5) : side === "needle" ? 418 : 310;
    this.shots.push({ ...copy(p), side, strength: power, hits: 1 + this.rank("pierce"), hit: new Set(),
      vx: Math.cos(a) * speed, vy: Math.sin(a) * speed, left: side === "enemy" ? 3.8 : side === "return" ? 1.6 : 1 });
  }
  private grid(p: Point) {
    const diagonal = this.has("rift");
    for (let i = 0; i < (diagonal ? 4 : 2); i++) {
      const a = i * Math.PI / (diagonal ? 4 : 2);
      this.mark([offset(p, a, -500), offset(p, a, 500)], plum, 0, .36);
      for (const b of this.bugs) {
        const d = Math.abs((b.x - p.x) * Math.sin(a) - (b.y - p.y) * Math.cos(a));
        if (d < b.radius + 14) this.hit(b, 18 + 13 * this.rank("grid"));
      }
    }
    if (this.has("lattice")) this.mine(p);
  }
  private mine(p: Point) {
    if (this.mines.length < 24) this.mines.push({ ...copy(p), time: this.time });
  }
  private ready(skill: Skill, interval: number) {
    if (!this.rank(skill) || this.time < (this.next[skill] ?? 0)) return false;
    const speed = skill === "mend" ? 1 : 1 + .18 * this.rank("haste");
    this.next[skill] = this.time + interval / speed;
    return true;
  }
  companions(origin = this.player, time = this.time) {
    const count = this.rank("twin");
    const points = [origin];
    for (let i = 0; i < count; i++) points.push(offset(origin, time * 1.6 + TAU * i / count, 44));
    return points;
  }
  wheels(origin = this.player, time = this.time) {
    const rank = this.rank("wheel");
    const blades: Point[] = [];
    if (!rank) return blades;
    for (const p of this.has("satellites") ? this.companions(origin, time) : [origin]) {
      for (let i = 0; i <= rank; i++) {
        blades.push(offset(p, time * (this.has("razor") ? 7 : 4.5) + i * TAU / (rank + 1), 65));
      }
    }
    return blades;
  }
  private technique(key: Weapon) {
    const { form, dye } = arsenal.get(key)!;
    const n = this.rank(key);
    const boosted = empowered(this.build, key);
    const p = this.player;
    const target = this.nearest(p, form === "wake" ? 470 : 305);
    if (!target) return;
    const a = angle(p, target);
    const aim = copy(target);
    const power = (13 + 10 * n) * (boosted ? 1.55 : 1);
    const reach = 1 + .12 * this.rank("scope");
    const tint = pigments[dye];
    // A wake can cover an enemy with both its tail and its radial pulse.
    // Merge the hits and let the pulse qualify for Shatter.
    const targets = new Map<Bug, boolean>();
    const line = (from: Point, to: Point, width: number) => {
      this.mark([from, to], tint);
      for (const b of this.bugs) if (touches(b, from, to, width * reach + b.radius)) targets.set(b, false);
    };
    const radial = (center: Point, radius: number) => {
      this.mark([center], tint, radius * reach, .36);
      for (const b of this.bugs) if (length(b, center) <= radius * reach + b.radius) targets.set(b, true);
    };
    switch (form) {
      case "lance":
        line(p, offset(p, a, 380), 8 + 2 * n);
        break;
      case "fan":
        for (let i = -n; i <= n; i++) line(p, offset(p, a + .31 * i, 174), 10);
        break;
      case "meteor":
        radial(aim, 52 + n * 10);
        break;
      case "relay": {
        const chain: Point[] = [p, target];
        targets.set(target, false);
        for (let i = 0; i < n + 1; i++) {
          const next = this.nearest(chain.at(-1)!, 135 * reach, chain);
          if (!next) break;
          chain.push(next);
          targets.set(next, false);
        }
        this.mark(chain, tint);
        break;
      }
      case "wake":
        for (let i = 1; i < this.trail.length; i++) {
          const right = this.trail[i];
          const left = this.trail[i - 1];
          for (const b of this.bugs) if (touches(b, left, right, 30 * reach + b.radius)) targets.set(b, false);
        }
        if (this.trail.length > 1) this.mark(this.trail, tint, 0, .45);
        radial(p, 64 + 13 * n);
        break;
      case "spokes":
        for (let i = 0; i < 3 + n; i++) line(p, offset(p, a + TAU * i / (3 + n), 310), 6);
        break;
      case "seal":
        line(offset(aim, a + 1.57, -164), offset(aim, a + 1.57, 164), 12 + n * 2);
        break;
    }
    let applied = 0;
    for (const [b, pulse] of targets) {
      if (b.hp <= 0 || b.elite && this.time < this.ward) continue;
      this.hit(b, power, dye === "rime", pulse);
      if (dye === "blight") b.stain = 2.4;
      if (dye === "tide" && !b.elite && !(charges(b) && b.timer <= windup)) {
        move(b, angle(b, aim), Math.min(56, length(b, aim)));
      }
      if (applied++ >= (boosted ? 3 : 1)) continue;
      if (dye === "cinder") this.sigils.push({ point: copy(b), at: this.time + .38, power: power * .68 });
      if (dye === "volt") this.lightning(b, 3, power * .46);
      if (dye === "quartz") {
        for (let i = 0; i < 5; i++) this.fire(b, a + i * TAU / 5, "needle", power * .46);
      }
    }
  }
  private attack() {
    for (const key of this.equipped) {
      if (this.ready(key, 2.3 - .23 * this.rank(key))) this.technique(key);
    }
    for (const s of this.sigils) if (this.time >= s.at) this.burst(s.point, 61, s.power);
    this.sigils = this.sigils.filter(s => this.time < s.at);
    const p = this.player;
    const radius = 1 + this.rank("scope") * .18;
    if (this.ready("needle", .47)) {
      const n = this.rank("needle");
      for (const source of this.companions()) {
        const target = this.nearest(source, 330);
        if (!target) continue;
        const count = source === p || this.has("prism") ? n : 1;
        for (let i = 0; i < count; i++) {
          const a = angle(source, target) + (i - (count - 1) / 2) * .135;
          this.fire(source, a, "needle", source === p ? 12 + n * 2 : 9);
        }
      }
    }
    for (const blade of this.wheels()) {
      for (const b of this.bugs) if (b.bite <= 0 && length(b, blade) < b.radius + 12) {
        this.hit(b, this.has("razor") ? 30 : 17, this.has("blizzard"));
        b.bite = .2;
      }
    }
    if (this.ready("bolt", 2 - .25 * this.rank("bolt"))) this.lightning(p, 2 + this.rank("bolt"), 19);
    if (this.ready("grid", 3.7 - .5 * this.rank("grid"))) this.grid(p);
    if (this.ready("mine", 1.75 - .32 * this.rank("mine"))) this.mine(p);
    if (this.ready("return", 1.8)) {
      const b = this.nearest(p, 365);
      for (let i = 0; i < this.rank("return"); i++) {
        this.fire(p, (b ? angle(p, b) : this.facing) + i * 2.4, "return", 26);
      }
    }
    if (this.ready("frost", 3.8 - this.rank("frost") * .7)) this.burst(p, 140 * radius, 13, true);
    if (this.ready("pulse", 3.1 - .48 * this.rank("pulse"))) {
      this.burst(p, 99 * radius, 18 + 9 * this.rank("pulse"));
      if (this.has("blossom")) for (let i = 0; i < 10; i++) this.fire(p, i * TAU / 10, "needle", 21);
    }
    if (this.hp < this.max && this.ready("mend", 46 - 8 * this.rank("mend"))) this.heal(1);
    for (const m of this.mines) {
      if (this.time - m.time < .25) continue;
      if (this.time - m.time >= 5 || this.nearest(m, 43)) {
        this.burst(m, 86 * radius, 25 + 12 * this.rank("mine"));
        m.time = -10;
      }
    }
    this.mines = this.mines.filter(m => m.time >= 0);
    for (const echo of this.echoes) {
      if (this.time < echo.at) continue;
      this.mark([...echo.points, echo.points[0]], plum, 0, .36);
      for (const b of this.bugs) if (inside(b, echo.points)) this.hit(b, echo.strength);
      if (this.has("thunder")) this.lightning(echo.points[0], 6, 28);
      if (this.has("mirror")) this.fire(echo.points[0], this.facing + Math.PI, "return", 45);
    }
    this.echoes = this.echoes.filter(e => e.at > this.time);
  }
  private projectiles() {
    for (const s of this.shots) {
      const back = s.side === "return" && s.left <= 1;
      if (back) {
        if (!s.returning) { s.hit.clear(); s.returning = true; }
        move(s, angle(s, this.player), 455 / HZ);
        if (length(s, this.player) < 14) s.left = 0;
      } else {
        s.x += s.vx / HZ;
        s.y += s.vy / HZ;
      }
      s.left -= 1 / HZ;
      if (s.side === "enemy") {
        if (s.left > 0 && length(s, this.player) < 12) {
          this.hurt();
          s.left = 0;
        }
        continue;
      }
      for (const b of this.bugs) {
        if (b.hp <= 0 || s.hit.has(b.id) || length(s, b) > b.radius + (s.side === "return" ? 11 : 4)) continue;
        s.hit.add(b.id);
        this.hit(b, s.strength * (back && this.has("rebound") ? 2.5 : 1));
        if (s.side === "needle") {
          if (this.has("arc")) this.lightning(b, 2, 9);
          if (!--s.hits) { s.left = 0; break; }
        }
      }
    }
    this.shots = this.shots.filter(s => s.left > 0);
  }
  private enemies() {
    const p = this.player;
    const count = this.bugs.length;
    for (let i = 0; i < count; i++) {
      const b = this.bugs[i];
      if (b.hp <= 0) continue;
      const kind = species(b.kind);
      const trait = variant(b.kind)?.trait;
      const d = length(b, p);
      if (d > 460) {
        Object.assign(b, offset(p, this.facing + (this.roll() - .5) * 3.8, 295));
        b.timer = HZ;
        continue;
      }
      b.flash = Math.max(0, b.flash - 1 / HZ);
      b.ice = Math.max(0, b.ice - 1 / HZ);
      b.bite -= 1 / HZ;
      if (b.stain > 0 && !(b.elite && this.ward > this.time)) {
        this.damage(b, 5 * Math.max(1, this.rank("dye")) / HZ);
        if (b.hp <= 0) continue;
        b.stain -= 1 / HZ;
      }
      const target = angle(b, p);
      let a = target;
      let speed = stats[kind][1] * (1 + Math.min(.95, this.time / 630));
      b.timer--;
      const charge = charges(b);
      if (charge) {
        if (b.timer > windup) b.angle = target;
        else if (b.timer > 0) speed = 0;
        else { speed = chargeSpeed(b); a = b.angle; }
      }
      if (kind === "guard") b.angle += 1.9 / HZ;
      if (kind === "archer" || kind === "brood") {
        if (d < 165) a += d < 115 ? Math.PI : Math.PI / 2;
      }
      if (kind === "moth") a += Math.sin(this.time * 4 + b.id) * 1.12;
      if (kind === "leech" && this.fibers.length) {
        const f = this.fibers[b.id % this.fibers.length];
        if (f.value && !f.pull && !f.gift && length(b, f) < d) {
          a = angle(b, f);
          if (length(b, f) < 10) { f.value = 0; b.hp = b.max; }
        }
      }
      const committed = charge && b.timer <= windup;
      if (b.timer <= (charge ? 1 - chargeSteps : 0)) {
        const pace = 1 + Math.min(.55, this.depth * .04);
        const cooldown = b.elite ? (b.hp < b.max / 2 ? 1.75 : 2.7) / pace : 2.8 + this.roll() * 1.8;
        b.timer = Math.ceil(cooldown * HZ);
        if (isBoss(kind)) this.barrage(kind, b, target);
        if (kind === "archer") this.fire(b, target, "enemy");
        if (trait === "hunter") {
          this.fire(b, target - .19, "enemy");
          this.fire(b, target + .19, "enemy");
        }
        if (trait === "nurse") {
          for (const other of this.bugs) {
            if (other !== b && !other.elite && other.hp > 0 && other.hp < other.max && length(b, other) < 90) {
              other.hp = Math.min(other.hp + 12, other.max);
              this.mark([b, other], plum);
            }
          }
        }
        if (trait === "sapper") this.trap(p, 34, 1.15);
        if (kind === "brood") {
          for (let k = 0; k < 3; k++) this.spawn("gnat", offset(b, k * TAU / 3, 22));
        }
      }
      const cuts = kind === "shear" || kind === "scissors";
      if (cuts || this.has("snare")) {
        const at = this.trail.findIndex((s, i, line) => i > 0 && touches(b, line[i - 1], s, b.radius + 4));
        if (at >= 0 && cuts) {
          this.trail.splice(0, at);
          this.mark([b], red, 20);
        } else if (at >= 0) { b.stain = 2; if (!committed) speed *= .24; }
      }
      // Keep a crowd readable without an all-pairs repulsion pass.
      for (let k = 1; !committed && k <= Math.min(6, count - 1); k++) {
        const near = this.bugs[(i + k + this.tick * 6) % count];
        const separation = length(near, b);
        if (separation > 0 && separation < .85 * (near.radius + b.radius)) move(b, angle(near, b), 1.4);
      }
      move(b, a, speed * (b.ice && !committed ? .28 : 1) / HZ);
      if (length(b, p) < b.radius + 8) {
        this.hurt();
        if (!b.elite) move(b, target, -32);
      }
    }
  }
  private drop(p: Point, value: number, gift = false) {
    if (this.fibers.length >= 180) this.fibers.shift();
    this.fibers.push({ ...copy(p), value, pull: gift, gift });
  }
  private loot() {
    const left: Bug[] = [];
    const count = this.bugs.length;
    for (let i = 0; i < count; i++) {
      const b = this.bugs[i];
      if (b.hp > 0) { left.push(b); continue; }
      this.kills++;
      this.points += b.elite ? 500 : 10;
      if (b.elite && this.hp > 0) {
        this.routes = crossroads(this.visited, () => this.roll());
      }
      const trait = variant(b.kind)?.trait;
      if (trait === "barbed") this.ring(b, 4, b.angle);
      if (trait === "spawn") this.spawn("dart", b);
      if (species(b.kind) === "split") for (let k = 0; k < 3; k++) this.spawn("gnat", offset(b, k * TAU / 3, 17));
      if (species(b.kind) === "bloom") for (let k = 0; k < 6; k++) this.fire(b, k * TAU / 6, "enemy");
      if (this.has("plague") && b.stain > 0) {
        for (const other of this.bugs) if (length(b, other) < 92) other.stain = 2;
      }
      const gift = b.elite || this.kills % 145 === 0;
      this.mark([b], gift ? gold : teal, gift ? 42 : 15);
      this.drop(b, b.elite ? 10 : 1, gift);
    }
    this.bugs = left.concat(this.bugs.slice(count));
    const radius = 84 + this.rank("magnet") * 43;
    if (this.has("harvest") && this.tick % (8 * HZ) === 0) this.vacuum = Math.max(this.vacuum, this.time + 1);
    for (const f of this.fibers) {
      const d = length(f, this.player);
      if (!f.value || d > 780 && !f.pull) { f.value = 0; continue; }
      if (f.pull || d < radius || this.time < this.vacuum) {
        f.pull = true;
        if (d < 19) {
          if (f.gift) { this.heal(1); this.vacuum = Math.max(this.vacuum, this.time + 1); }
          this.xp += f.value;
          f.value = 0;
        } else move(f, angle(f, this.player), 388 / HZ);
      }
    }
    this.fibers = this.fibers.filter(f => f.value);
  }
  private stitch() {
    const p = this.player;
    const tail = this.trail;
    const limit = 3.1 + .8 * this.rank("silk");
    while (tail.length && this.time - tail[0].time > limit) tail.shift();
    if (tail.length && length(tail.at(-1)!, p) < 4) return;
    const closed = loop(tail, p);
    if (closed) {
      const { points, area } = closed;
      this.loops++;
      this.area += area;
      this.chain = this.time - this.lastLoop < 4 ? this.chain + 1 : 1;
      this.lastLoop = this.time;
      const power = (42 + Math.sqrt(area) * .43) * (1 + .4 * this.rank("knot"));
      let caught = 0;
      for (const b of this.bugs) {
        const enclosed = inside(b, points);
        if (enclosed) caught++;
        if (enclosed || this.has("seam") && length(p, b) <= 104) this.hit(b, power);
      }
      for (const s of this.shots) if (s.side === "enemy" && inside(s, points)) s.left = 0;
      for (const f of this.fibers) if (inside(f, points)) f.pull = true;
      if (this.has("feast") && caught >= 4) this.heal(1);
      if (this.has("bloom")) for (let i = 0; i < 4; i++) this.mine(points[Math.floor(i * points.length / 4)]);
      for (let i = 1; i <= this.rank("echo"); i++) {
        this.echoes.push({ at: this.time + i * .45, points, strength: power * .65 });
      }
      this.mark([...points, points[0]], teal, 0, .47);
      this.points += caught * Math.min(this.chain, 5) * 26;
      this.combo = caught;
      if (this.chain % 3 === 0) {
        this.vacuum = Math.max(this.vacuum, this.time + .6);
        this.burst(p, 156, 46);
        this.points += 100;
        this.signal("surge");
      } else this.signal("loop");
      for (const site of this.buildings) if (!site.lit && inside(site, points)) this.kindle(site);
      tail.length = 0;
    }
    tail.push({ ...copy(p), time: this.time });
  }
  step(direction: number | undefined, dash = false) {
    if (this.done || this.choosing) return;
    this.tick++;
    this.immune = Math.max(0, this.immune - 1 / HZ);
    this.shield = Math.max(0, this.shield - 1 / HZ);
    this.dash = Math.max(0, this.dash - 1 / HZ);
    for (const m of this.marks) m.left -= 1 / HZ;
    this.marks = this.marks.filter(m => m.left > 0);
    this.waves();
    // A segment starts when the shuttle departs, even after a long stop
    // or a dash on the very first tick.
    const start = this.trail.at(-1);
    if (start) start.time = this.time;
    else this.trail.push({ ...this.player, time: this.time });
    if (direction !== undefined) {
      this.facing = direction;
      move(this.player, direction, (151 + this.rank("step") * 16) / HZ);
    }
    if (dash && !this.dash) {
      if (this.has("wake")) this.mine(this.player);
      const from = copy(this.player);
      move(this.player, this.facing, 94);
      this.mark([from, this.player], teal);
      // Thread a bullet anywhere along the dash, even between ticks.
      for (const shot of this.shots) {
        if (shot.side !== "enemy" || !touches(shot, from, this.player, 19)) continue;
        shot.left = 0;
        this.drop(shot, 2);
        this.points += 35;
        this.mark([shot], gold, 28);
        this.signal("thread");
      }
      this.immune = Math.max(this.immune, .4);
      this.dash = this.cooldown;
      if (this.has("crossfire")) this.grid(this.player);
    }
    this.stitch();
    this.hazardsStep();
    this.network();
    this.attack();
    this.projectiles();
    this.enemies();
    this.loot();
    if (this.tick === 1 || this.tick % (4 * HZ) === 0 || this.done || this.canFinish) {
      const { x, y } = this.player;
      const pick = this.area ? Math.min(100, Math.sqrt(this.area) * .5) :
        50 + 28 * Math.sin(x / 90) + 22 * Math.cos(y / 87);
      if (this.picks.length === 70) { this.picks.shift(); this.yarns.shift(); }
      this.picks.push(Math.round(pick));
      this.yarns.push(this.area ? 6 : this.color);
      this.area = 0;
    }
    // Settle full bars before offering a fork, including the option to finish.
    if (this.level === 45 && this.xp >= this.goal) {
      const bars = Math.floor(this.xp / this.goal);
      this.xp %= this.goal;
      this.heal(bars);
      this.points += 200 * bars;
    } else if (!this.choosing && !this.done && this.xp >= this.goal) {
      this.xp -= this.goal;
      this.level++;
      this.offer();
    }
  }
}

// One character per simulation step, plus upgrades, redraws and forks. Even a
// five-minute run takes under 18 KiB and contains no raw input events.
export interface Tape { seed: number; moves: string; gate?: Gate }
export interface Shelf { round?: Tape; pieces: Piece[]; record: number; sound: boolean; dock: boolean }
export const REDRAW = 260;
export const SELECT = 261;
const directions = 128;
export function command(direction: number | undefined, dash: boolean) {
  const heading = direction === undefined ? directions :
    (Math.round(direction * directions / TAU) % directions + directions) % directions;
  return heading + (dash ? directions + 1 : 0);
}
export function apply(game: Rush, code: number) {
  if (game.done || !Number.isInteger(code)) return false;
  if (game.routes.length) {
    if (!game.routes[code - SELECT] && !(game.canFinish && code === SELECT + 2)) return false;
    game.choose(code - SELECT);
  } else if (game.choices.length) {
    if (code === REDRAW && game.rerolls) game.redraw();
    else if (game.choices[code - SELECT]) game.choose(code - SELECT);
    else return false;
  } else {
    if (code < 0 || code >= 2 * (directions + 1)) return false;
    const aim = code % (directions + 1);
    game.step(aim === directions ? undefined : aim * TAU / directions, code > directions);
  }
  return true;
}

export function readShelf(raw: string | null): Shelf {
  if (raw === null) return { sound: false, dock: true, pieces: [], record: 0 };
  if (raw.length > 120000) throw new Error("Invalid album");
  const { pieces, record, sound, dock, round }: Shelf = JSON.parse(raw);
  const valid = (n: number, limit = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(n) && n >= 0 && n <= limit;
  const cloth = (piece: Piece) =>
    valid(piece.seed, 0xffffffff) && valid(piece.points, Number.MAX_SAFE_INTEGER) &&
    Array.isArray(piece.picks) && Array.isArray(piece.yarns) && piece.picks.length > 0 && piece.picks.length <= 70 &&
    piece.picks.length === piece.yarns.length && piece.picks.every(n => valid(n, 100)) &&
    piece.yarns.every(n => valid(n, 6));
  if (!Array.isArray(pieces) || pieces.length > KEEP || !pieces.every(cloth) || !valid(record) ||
    typeof dock !== "boolean" || typeof sound !== "boolean" || round !== undefined && (!valid(round.seed, 0xffffffff) ||
      typeof round.moves !== "string" || round.moves.length > HZ * LIMIT + 56)) throw new Error("Invalid run");
  if (round?.gate !== undefined) {
    const g = round.gate, { realm, ruler, shrine, peril } = g.route;
    const owned = Object.keys(g.build) as Skill[];
    if (!cloth(g) || g.seed !== round.seed || !valid(g.act, 1e8) || g.act < 3 ||
      !valid(g.color, 5) || !valid(g.tick, g.act * LIMIT * HZ) || g.tick < FINAL * HZ ||
      !realms.includes(realm) ||
      !(rulers[realm] as readonly Ruler[]).includes(ruler) || shrines[realms.indexOf(realm)] !== shrine ||
      typeof peril !== "boolean" || !Array.isArray(g.recent) || g.recent.length !== 3 || g.recent[2] !== realm ||
      new Set(g.recent).size !== 3 || !g.recent.every(key => realms.includes(key)) ||
      !owned.every(k => skills.includes(k) && [1, 2, 3].includes(rank(g.build, k))) ||
      !g.build.needle || owned.filter(k => weapons.has(k)).length > 6 ||
      owned.reduce((sum, k) => sum + rank(g.build, k), 0) > 45 ||
      !valid(g.hp, 8 + rank(g.build, "heart") * 2) || !g.hp || !valid(g.spools, g.act) ||
      !valid(g.rerolls, 3 + g.act * 3) || !valid(g.xp, 5000) ||
      ![g.loops, g.kills, g.captured].every(n => valid(n))) throw new Error("Invalid gate");
  }
  return { pieces, record, sound, dock, round };
}
