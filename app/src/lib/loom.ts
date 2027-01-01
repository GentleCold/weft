import {
  arms, arsenal, bosses, crossroads, isBoss, realms, rulers, shrines, species, traits, variant, variants,
  type Dye, type Insect, type Kind, type Realm, type Route, type Ruler, type Shrine, type Trait, type Weapon,
} from "./expedition";
import {
  angle, copy, crosses, inside, length, loop, move, offset, pattern, touches, type Knot, type Point,
} from "./knots";

export { inside, loop, offset, type Point } from "./knots";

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
export const relics = [
  "double", "enduring", "reverse", "living", "rewind", "threads", "gravity", "borrow", "replica", "greed",
] as const;
export const skills = [...core, ...arms, ...relics];
export type Skill = typeof skills[number];
export const rare = (key: Skill) => (relics as readonly Skill[]).includes(key);
export const events = ["courier", "clash", "rain", "wanderer", "rescue"] as const;
type Incident = typeof events[number];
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
const maxHealth = (build: Build) => rank(build, "borrow") ? 1 : 8 + 2 * rank(build, "heart");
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
interface Bug extends Point {
  id: number; kind: Kind; hp: number; max: number; radius: number; elite: boolean; armor: boolean;
  extra?: Trait; stun: number; special?: "courier" | "wanderer"; cache: number;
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
  return !b.stun && charges(b) && b.timer > 0 && b.timer <= windup ? chargeSpeed(b) * chargeSteps / HZ : 0;
}

interface Shot extends Point {
  side: "enemy" | "needle" | "return"; vx: number; vy: number; left: number; strength: number;
  hits: number; grazed?: boolean; stolen?: boolean; returning?: boolean; hit: Set<number>;
}
interface Fiber extends Point { value: number; pull: boolean; gift: boolean }
interface Mark { closed: boolean; points: Point[]; color: string; left: number; duration: number; radius: number }
interface Stitch extends Point { time: number }
interface Thread { a: Point; b: Point; armed: number; ends: number; source: number }
interface Pulse extends Point { at: number; radius: number; power: number }
interface Building extends Point { kind: Shrine; lit: boolean }
const encounters = [55, 130, FINAL];
const deadlines = [95, 172, LIMIT];
export interface Piece { seed: number; picks: number[]; yarns: number[]; motifs?: number[]; points: number }
// Only permanent rewards cross an endless gate. Starting a fresh board
// here bounds both replay cost and save size independently of run length.
interface Gate extends Piece {
  motifs: number[];
  act: number; tick: number; level: number; mastery: number; spent: boolean;
  route: Route; recent: Realm[]; build: Build; color: number;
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
  mastery = 0;
  private spent = false;
  private reward = false;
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
  cores: Point[] = [];
  webs: Thread[] = [];
  beam?: Thread;
  private beamAt = 0;
  shadow: Point[] = [];
  private caster?: Bug;
  history: Stitch[] = [];
  private anchor?: Point;
  private back?: Point;
  private drift = { x: 0, y: 0 };
  private portalAt = 0;
  light = 0;
  current = 0;
  flames = 0;
  doors: Point[] = [];
  second: Stitch[] = [];
  private pivot?: Point;
  private knots: Knot[] = [];
  private repeats?: { points: Point[]; at: number; power: number };
  pulls: Pulse[] = [];
  grace = 0;
  focus = 0;
  grazes = 0;
  charge = false;
  private fusion: Trait[] = [];
  private fusedUntil = 0;
  private nextThread = 0;
  private startTick = 0;
  incident?: { kind: Incident; until: number; progress: number; point: Point };
  private motif = 0;
  private threadColor?: number;
  private flawless = true;
  motifs: number[] = [];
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
      this.level = gate.level;
      this.mastery = gate.mastery;
      this.spent = gate.spent;
      this.motifs = [...gate.motifs];
      for (const skill of Object.keys(this.build) as Skill[]) {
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
  get max() { return maxHealth(this.build); }
  get goal() { return 2 + Math.ceil(this.level ** 1.45 * 1.22); }
  get held() { return skills.filter(s => weapons.has(s) && this.rank(s)).length; }
  get cooldown() { return 3.2 - .48 * this.rank("dash"); }
  get act() { return this.checkpoint?.act ?? this.visited.length - 1; }
  get depth() { return Math.max(0, this.act - 2); }
  get chapter() { return this.act + 1; }
  get mirror() { return this.chapter === 15 || this.chapter > 20 && (this.seed + this.act) % 4 === 0; }
  get twins() {
    return this.chapter === 10 || this.chapter === 20 || this.chapter > 20 && (this.seed + this.act) % 3 === 1;
  }
  get counter() { return this.chapter >= 11 && this.chapter <= 14 || this.chapter > 20; }
  terrain(realm: Realm) {
    return this.route.realm === realm || this.chapter >= 7 && this.visited.at(-2) === realm;
  }
  get rage() { return Math.max(0, this.tick - this.deadlineTick) / HZ; }
  get encounter() {
    return this.checkpoint ? this.checkpoint.tick + HZ * Math.max(18, 34 - 2 * this.depth) :
      Math.max(this.startTick + 18 * HZ, encounters[this.act] * HZ);
  }
  get deadlineTick() {
    return this.checkpoint ? this.encounter + HZ * Math.max(32, 54 - this.depth * 2) :
      Math.max(this.encounter + 30 * HZ, deadlines[this.act] * HZ);
  }
  get chainLeft() { return this.chain ? Math.max(0, 1 - (this.time - this.lastLoop) / 4.5) : 0; }
  get canFinish() { return this.act >= 2 && !!this.routes.length; }
  get choosing() { return !!(this.routes.length || this.choices.length); }
  get done() { return this.won || this.hp <= 0; }
  rank(key: Skill) { return rank(this.build, key); }
  has(bond: Bond) { return this.active.has(bond); }
  private roll() {
    this.random = (Math.imul(this.random, 1664525) + 1013904223) >>> 0;
    return this.random / 4294967296;
  }
  private offer(special = false) {
    if (special) {
      const pool = relics.filter(s => !this.rank(s));
      if (pool.length >= 3) {
        this.choices = [];
        while (pool.length && this.choices.length < 3) {
          this.choices.push(...pool.splice(Math.floor(this.roll() * pool.length), 1));
        }
        return;
      }
    }
    const full = this.held >= 6;
    const pool = skills.filter(s => !rare(s) && this.rank(s) < 3 && !this.choices.includes(s) &&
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
    if (!this.rerolls || !this.choices.length || rare(this.choices[0])) return;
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
          build: { ...this.build }, color: this.color, level: this.level, mastery: this.mastery, spent: this.spent,
          hp: Math.min(this.max, this.hp + gifts + (route.peril ? 0 : 2)),
          xp: this.xp + this.fibers.reduce((sum, f) => sum + (this.rank("greed") && !f.pull ? 0 : f.value), 0),
          kills: this.kills, loops: this.loops, captured: this.captured,
          spools: this.spools + Number(route.peril), rerolls: this.rerolls + (route.peril ? 2 : 0),
        };
        Object.assign(this, new Rush(this.seed, gate));
        return;
      }
      this.route = route;
      this.visited.push(route.realm);
      this.history = [];
      this.second = [];
      this.knots = [];
      this.pulls = [];
      this.shadow = [];
      this.caster = undefined;
      this.webs = [];
      this.anchor = this.back = this.pivot = undefined;
      this.repeats = undefined;
      this.incident = undefined;
      this.flames = this.light = this.portalAt = 0;
      this.drift = { x: 0, y: 0 };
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
    if (card === "borrow") { this.hp = 1; this.grace = this.time + 4; }
    if (card === "heart") this.heal(2);
    if (card === "shield") this.shield = 0;
    this.choices = [];
    for (const key of bonds) if (linked(this.build, key)) this.active.add(key);
  }
  piece(): Piece & { motifs: number[] } {
    return {
      seed: this.seed, picks: [...this.picks], yarns: [...this.yarns], motifs: [...this.motifs], points: this.points,
    };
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
    const bossScale = this.depth ? 9 + this.depth * (1.45 + this.depth * .12) : [1.6, 4, 8.75][this.act];
    const scale = elite ? bossScale * (this.twins ? .62 : 1) : (1 + this.time / 70) * (variant(kind) ? 1.22 : 1);
    const hp = Math.round(health * scale * (this.route.peril ? 1.23 : 1));
    const trait = variant(kind)?.trait;
    const extra = trait && this.chapter >= 4 ? traits[(traits.indexOf(trait) + 1 + this.serial % 5) % 6] : undefined;
    const bug: Bug = { ...copy(p), id: ++this.serial, kind, radius, elite, hp, max: hp,
      extra, cache: 0, stun: 0, armor: trait === "armored" || extra === "armored", angle: this.roll() * TAU,
      timer: Math.ceil((1 + this.roll() * 1.7) * HZ), flash: 0, ice: 0, bite: 0, stain: 0 };
    this.bugs.push(bug);
    return bug;
  }
  private waves() {
    const phase = wave(this.time);
    const group = groups[this.depth ? 4 + this.depth % 4 : phase];
    if (this.time >= this.spawnAt) {
      const locals = variants.filter(v => v.realm === this.route.realm);
      const kind = this.time >= 12 && this.roll() < (this.route.peril ? .55 : .34) ?
        locals[Math.floor(this.roll() * locals.length)].key : group[Math.floor(this.roll() * group.length)];
      const rival = this.rank("needle") + this.rank("pierce") > this.rank("wheel") + this.rank("pulse") ?
        "guard" : "archer";
      this.spawn(this.counter && this.serial % 4 === 0 ? rival : kind,
        offset(this.player, this.roll() * TAU, 285 + this.roll() * 48));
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
    // A staggered fan cuts across a fixed orbit. The center lane stays open.
    if (elapsed >= 24 * HZ && elapsed % (HZ * (this.depth ? 6 : 9)) === 0) {
      const center = this.facing + Math.sin(this.time) * .72;
      const origin = offset(this.player, center, 191);
      for (const k of [-3, -2, -1, 1, 2, 3]) this.fire(origin, center + Math.PI + k * .17, "enemy");
    }
    // In later waves a second archer fires across the gap, one beat later.
    if (this.time >= 50 && elapsed % (7 * HZ) === HZ) {
      const origin = offset(this.player, this.facing + .85, 184);
      const a = angle(origin, this.player);
      for (let i = -2; i <= 2; i++) this.fire(origin, a + i * .31, "enemy");
    }
    if (this.tick === this.encounter) {
      this.spawn(this.route.ruler, offset(this.player, this.facing + Math.PI, 218));
      if (this.twins) {
        const companion = bosses[(bosses.indexOf(this.route.ruler) + 1 + this.seed % 11) % bosses.length];
        this.spawn(companion, offset(this.player, this.facing, 202));
      }
      this.signal("boss");
    }
  }
  private place() {
    this.startTick = this.tick;
    this.flawless = true;
    const start = this.roll() * TAU;
    this.doors = this.terrain("ruins") ?
      [-1, 1].map(side => offset(this.player, start + 1, side * 114)) : [];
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
  private incidentStep() {
    const elapsed = this.tick - this.startTick;
    if (elapsed === (this.depth ? 5 : 17) * HZ) {
      const kind = events[(this.seed + this.act * 3) % events.length];
      const point = offset(this.player, this.facing, 113);
      this.incident = { kind, point, until: this.time + 10, progress: 0 };
      if (kind === "courier" || kind === "wanderer") {
        const guest = this.spawn(kind === "courier" ? "leech" : "shell", point);
        if (guest) {
          guest.special = kind;
          guest.radius = kind === "courier" ? 14 : 23;
          guest.hp = guest.max = (kind === "courier" ? 75 : 380) * (1 + this.time / 84);
        }
      }
      if (kind === "clash") {
        for (const side of [-1, 1]) for (let i = -3; i <= 3; i++) {
          this.spawn(side < 0 ? "mite" : "dart", { x: this.player.x + side * 200, y: this.player.y + i * 39 });
        }
      }
    }
    const event = this.incident;
    if (!event) return;
    const { kind, progress, until } = event;
    if (this.time >= until) {
      this.bugs = this.bugs.filter(b => !b.special);
      this.incident = undefined;
      if (kind === "rain" && progress >= 3) this.prize();
      return;
    }
    if (kind === "rain" && elapsed % 10 === 0) {
      const pos = offset(this.player, elapsed / 20, 210);
      for (const side of [-1, 0, 1]) this.fire(pos, angle(pos, this.player) + side * .24, "enemy");
    }
    if (kind === "clash" && elapsed % 8 === 0) {
      for (const b of this.bugs) {
        if (b.kind !== "mite" || b.hp <= 0) continue;
        const rival = this.bugs.find(f => f.kind === "dart" && f.hp > 0 && length(b, f) < 52);
        if (rival) {
          this.mark([b, rival], plum);
          this.hit(b, 6);
          this.hit(rival, 6);
        }
      }
    }
  }
  private prize() {
    this.points += 350;
    this.heal(1);
    this.rerolls++;
    this.signal("prize");
  }
  private fieldStep(from: Point, dashed: boolean) {
    const p = this.player;
    this.incidentStep();
    if (this.terrain("grove") && this.buildings.length) {
      const vine = this.buildings[0];
      if (length(p, vine) < 22 && !this.anchor) this.anchor = copy(vine);
      if (this.anchor && length(p, this.anchor) > 275) this.anchor = undefined;
    }
    if (this.terrain("kiln") && this.tick % (7 * HZ) === 0) this.flames = this.time + 2.5;
    if (this.terrain("frost") && dashed) {
      for (const b of this.bugs) if (touches(b, from, p, 52)) {
        this.hit(b, b.ice ? 115 : 28, true);
        this.mark([b], ice, 38);
      }
    }
    if (this.doors.length && this.time >= this.portalAt) {
      const i = this.doors.findIndex(d => touches(d, from, p, 16));
      if (i >= 0) {
        this.trail.push({ ...this.doors[i], time: this.time });
        Object.assign(p, this.doors[1 - i]);
        this.portalAt = this.time + 1.1;
        this.mark(this.doors, plum, 0, .55);
        this.immune = Math.max(this.immune, .35);
      } else if (this.doors.every(d => length(d, p) > 430)) {
        this.doors = [-1, 1].map(side => offset(p, this.facing + side * .84, 177));
      }
    }
    this.history.push({ ...p, time: this.time });
    if (this.history.length > 3 * HZ + 1) this.history.shift();
    if (this.rage > 0) {
      const over = this.tick - this.deadlineTick;
      if (over === 1) this.signal("rage");
      if (over % (2 * HZ) === 0) {
        this.ring(offset(p, this.time, 124), 10, this.time);
        if (this.rage >= 6) {
          // Escalating attrition keeps the input log bounded even with regeneration.
          this.lose(Math.floor(this.rage / 6));
        }
      }
    }
  }
  weak(b: Bug) {
    if (!b.elite || b.stun || this.ward > this.time || b.hp <= 0) return;
    return offset(b, angle(b, this.player), b.radius + 19);
  }
  private interrupt(b: Bug) {
    if (b.stun || b.hp <= 0) return;
    if (this.caster === b) this.shadow = [];
    b.stun = 1.6;
    b.timer = Math.ceil(1.8 * HZ);
    this.webs = this.webs.filter(w => w.source !== b.id);
    this.mark([b], gold, 68, .45);
    this.points += 80;
    this.signal("break");
  }
  private bossStep(from: Point, dashed: boolean) {
    const p = this.player;
    const boss = this.boss;
    if (!boss) return;
    if (this.cores.length && this.ward <= this.time) this.cores = [];
    if (dashed) this.breakCores(q => touches(q, from, p, 18));
    const cut = dashed && this.webs.find(web => web.ends > this.time &&
      (crosses(from, p, web.a, web.b) || touches(p, web.a, web.b, 8)));
    if (cut) {
      const spider = this.bugs.find(b => b.id === cut.source);
      if (spider) this.interrupt(spider);
      this.dash = 0;
    }
    this.webs = this.webs.filter(web => {
      if (web.ends <= this.time) return false;
      if (web.armed <= this.time && touches(p, web.a, web.b, 8)) this.hurt();
      return true;
    });
    this.caster = this.bugs.find(b => b.kind === "oracle") ?? (this.mirror ? boss : undefined);
    if (this.caster && !this.caster.stun) {
      const past = this.history.at(-2 * HZ - 1);
      if (past) {
        this.shadow.push(past);
        if (this.shadow.length > HZ) this.shadow.shift();
        if (this.shadow.some((q, i, line) => i && touches(p, line[i - 1], q, 8))) this.hurt();
        if (this.mirror && this.tick % 12 === 0) this.fire(past, angle(past, p), "enemy");
      }
    }
    if (!this.twins) return;
    const other = this.bugs.find(b => b.elite && b !== boss && b.hp > 0);
    if (!other) { this.beam = undefined; return; }
    if (this.time >= this.beamAt && !this.beam) {
      this.beam = { a: boss, b: other, armed: this.time + 1.2, ends: this.time + 4, source: boss.id };
    }
    if (!this.beam) return;
    if (this.time >= this.beam.ends) { this.beamAt = this.time + 1; this.beam = undefined; }
    else if (dashed && (crosses(from, p, boss, other) || touches(p, boss, other, 12))) this.breakBeam();
    else if (this.time >= this.beam.armed && touches(p, boss, other, 10)) this.hurt();
  }
  private breakBeam() {
    for (const b of this.bugs) if (b.elite) this.interrupt(b);
    this.beamAt = this.time + 5;
    this.beam = undefined;
    this.dash = 0;
  }
  private breakCores(caught: (p: Point) => boolean) {
    if (!this.cores.length) return;
    this.cores = this.cores.filter(q => {
      if (!caught(q)) return true;
      this.ward -= .95;
      this.mark([q], gold, 32);
      this.points += 50;
      return false;
    });
    if (!this.cores.length && this.boss) {
      this.ward = 0;
      this.interrupt(this.boss);
      this.burst(this.boss, 134, 160);
    }
  }
  private barrage(kind: Ruler, origin: Bug, a: number) {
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
      case "widow": {
        const mid = offset(p, this.facing, 73);
        this.webs.push({ a: offset(mid, a + 1.57, 136), b: offset(mid, a + 1.57, -136),
          armed: this.time + .8, ends: this.time + 4, source: origin.id });
        for (const side of [-1, 1]) this.spawn("shear", offset(origin, a + side, 28));
        for (const s of this.trail.filter((_, i) => i % 28 === 0)) this.trap(s, 36, 1.04);
        break;
      }
    }
  }
  // A warning stays at its original world position. The attack lands
  // once, so a clean sidestep or a timed dash always clears it.
  private hazardsStep() {
    if (this.boss && this.tick % (3 * HZ) === 0 && !this.boss.stun) {
      const boss = this.boss;
      const a = angle(boss, this.player);
      for (const i of [-2, -1, 0, 1, 2]) this.fire(boss, a + i * .26, "enemy");
    }
    if (this.time >= this.trapAt) {
      this.trapAt = this.time + (this.time < FINAL ? 6 - this.time / 58 : 2.25 - this.phase * .32);
      const p = this.player;
      const r = Math.min(92, 50 + this.time * .1);
      const delay = Math.max(.62, 1.1 - this.time * .0011);
      this.trap(p, r, delay);
      if (this.time >= 42) {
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
    if (this.immune > 0 || !this.hp) return;
    this.immune = .96;
    const borrowed = this.grace > this.time;
    const block = borrowed || this.rank("shield") && this.shield <= 0;
    if (borrowed) this.grace = 0;
    else if (block) {
      this.shield = 21 - this.rank("shield") * 3;
      if (this.has("shelter")) this.heal(1);
      if (this.has("halo")) this.burst(this.player, 138, 52);
    } else return this.lose(1);
    this.impact = { time: this.time, blocked: true };
    this.signal("block");
  }
  private lose(amount: number) {
    this.hp = Math.max(0, this.hp - amount);
    this.flawless = false;
    this.combo = this.chain = 0;
    if (!this.hp && this.rank("rewind") && !this.spent) {
      this.spent = true;
      this.hp = Math.min(3, this.max);
      this.burst(this.player, 178, 520, true);
      this.mark(this.history, gold, 0, .75);
      if (this.history.length) Object.assign(this.player, copy(this.history[0]));
      this.trail = [];
      this.immune = 2;
      this.signal("rewind");
      return;
    }
    this.impact = { time: this.time, blocked: false };
    this.signal("hurt");
  }
  private hit(bug: Bug, power: number, freeze = false, radial = false) {
    if (bug.hp <= 0 || bug.elite && this.ward > this.time) return;
    let amount = power * (1 + this.rank("power") * .2);
    if (this.roll() < this.rank("crit") * .12) amount *= this.has("forge") ? 3.5 : 2;
    amount *= 1 + this.spools * .14;
    amount *= 1 + Math.sqrt(this.mastery) * .15;
    if (bug.elite) {
      const guarded = !bug.stun && this.tick - this.encounter < 8 * HZ;
      amount *= bug.stun ? 1.7 : guarded ? .14 : .72;
      if (this.chapter === 20 && this.phase >= 2) amount *= .78;
    }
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
    const stages = this.chapter === 20 ? 4 : 3;
    if (!bug.elite || this.act < 2 || this.phase >= stages - 1 || bug !== this.boss) return;
    const threshold = bug.max * (stages - 1 - this.phase) / stages;
    if (bug.hp <= threshold) {
      bug.hp = threshold;
      this.phase++;
      this.ward = this.time + 3.5;
      this.cores = [0, 1, 2].map(i => offset(bug, angle(bug, this.player) + i * TAU / 3, 65));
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
        if (source === p && this.rank("threads") && this.time >= this.nextThread) {
          const closed = loop(this.trail, target);
          if (closed) {
            this.nextThread = this.time + 1;
            this.mark([source, target], teal);
            this.close(closed, 2, false);
          }
        }
        const count = source === p || this.has("prism") ? n + Number(this.mastery >= 1) : 1;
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
      if (s.stolen) {
        const target = this.nearest(s, 510);
        if (target) {
          const a = angle(s, target);
          s.vx = Math.cos(a) * 390;
          s.vy = Math.sin(a) * 390;
        }
      }
      const back = s.side === "return" && s.left <= 1;
      if (back) {
        if (!s.returning) { s.hit.clear(); s.returning = true; }
        move(s, angle(s, this.player), 455 / HZ);
        if (length(s, this.player) < 14) s.left = 0;
      } else {
        const speed = s.side === "enemy" && this.time < this.focus ? .28 : 1;
        s.x += s.vx * speed / HZ;
        s.y += s.vy * speed / HZ;
      }
      s.left -= 1 / HZ;
      if (s.side === "enemy") {
        const distance = length(s, this.player);
        if (!s.grazed && s.left > 0 && distance >= 12 && distance < 23 && !this.immune) {
          s.grazed = true;
          this.grazes = Math.min(5, this.grazes + 1);
          this.mark([s], gold, 16);
        }
        if (s.left > 0 && distance < 12) {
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
      const local = variant(b.kind)?.trait;
      const trait = (t: Trait) => local === t || b.extra === t;
      const d = length(b, p);
      if (d > 460) {
        Object.assign(b, offset(p, this.facing + (this.roll() - .5) * 3.8, 295));
        b.timer = HZ;
        continue;
      }
      b.flash = Math.max(0, b.flash - 1 / HZ);
      b.ice = Math.max(0, b.ice - 1 / HZ);
      b.bite -= 1 / HZ;
      if (b.stun > 0) { b.stun = Math.max(0, b.stun - 1 / HZ); continue; }
      if (b.stain > 0 && !(b.elite && this.ward > this.time)) {
        this.damage(b, 5 * Math.max(1, this.rank("dye")) / HZ);
        if (b.hp <= 0) continue;
        b.stain -= 1 / HZ;
      }
      const target = angle(b, p);
      let a = target;
      let speed = stats[kind][1] * (1 + Math.min(.95, this.time / 630));
      if (b.special === "courier") { a += d < 154 ? 2.3 : 1.2; speed = 132; }
      if (kind === "scissors" && this.trail.length > 2) a = angle(b, this.trail[this.trail.length >> 1]);
      if (kind === "queen" && this.tick % 9 === 0) {
        const f = this.fibers.find(f => !f.gift && !f.pull && f.value && length(f, b) < 170);
        if (f) { b.cache += f.value; f.value = 0; this.mark([f, b], plum); }
      }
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
      if (kind === "leech" && !b.special && this.fibers.length) {
        const f = this.fibers[b.id % this.fibers.length];
        if (f.value && !f.pull && !f.gift && length(b, f) < d) {
          a = angle(b, f);
          if (length(b, f) < 10) { f.value = 0; b.hp = b.max; }
        }
      }
      const committed = charge && b.timer <= windup;
      if (b.timer <= (charge ? 1 - chargeSteps : 0)) {
        const pace = 1.14 + Math.min(.55, this.depth * .04) + Math.min(.65, this.rage * .05);
        const cooldown = b.elite ? (b.hp < b.max / 2 ? 1.75 : 2.7) / pace : 2.8 + this.roll() * 1.8;
        b.timer = Math.ceil(cooldown * HZ);
        if (isBoss(kind)) {
          this.barrage(kind, b, target);
          if (this.chapter === 20 && this.phase) this.barrage(bosses[this.phase * 3], b, target);
        }
        if (b.special === "wanderer") {
          this.ring(b, 12, this.time);
          this.trap(p, 55, .85);
        }
        if (kind === "archer") this.fire(b, target, "enemy");
        if (trait("hunter")) {
          this.fire(b, target - .19, "enemy");
          this.fire(b, target + .19, "enemy");
        }
        if (trait("nurse")) {
          for (const other of this.bugs) {
            if (other !== b && !other.elite && other.hp > 0 && other.hp < other.max && length(b, other) < 90) {
              other.hp = Math.min(other.hp + 12, other.max);
              this.mark([b, other], plum);
            }
          }
        }
        if (trait("sapper")) this.trap(p, 34, 1.15);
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
      if (this.time < this.focus) speed *= .32;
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
      if (b.special) {
        if (b.special === "wanderer") this.reward = true;
        else for (let k = 0; k < 6; k++) this.drop(offset(b, k * TAU / 6, 32), 3);
        this.prize();
        this.incident = undefined;
      }
      if (b.elite) {
        this.motif = 10 + bosses.indexOf(b.kind as Ruler) + (this.flawless ? 12 : 0);
        this.beam = undefined;
        if (this.caster === b) {
          this.shadow = [];
          this.caster = undefined;
        }
      }
      if (b.elite && this.hp > 0 && !this.routes.length && !this.bugs.some(f => f.elite && f.hp > 0)) {
        this.routes = crossroads(this.visited, () => this.roll());
      }
      const local = variant(b.kind)?.trait;
      const trait = (t: Trait) => local === t || b.extra === t;
      if (trait("barbed")) this.ring(b, 4, b.angle);
      if (trait("spawn")) this.spawn("dart", b);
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
    if (this.webs.length) this.webs = this.webs.filter(w => this.bugs.some(b => b.id === w.source));
    const radius = 84 + this.rank("magnet") * 43;
    if (this.has("harvest") && this.tick % (8 * HZ) === 0) this.vacuum = Math.max(this.vacuum, this.time + 1);
    for (const f of this.fibers) {
      const d = length(f, this.player);
      if (!f.value || d > 780 && !f.pull) { f.value = 0; continue; }
      if (f.pull || !this.rank("greed") && (d < radius || this.time < this.vacuum)) {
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
  private steal(b: Bug, power: number) {
    if (!isBoss(b.kind)) return;
    this.interrupt(b);
    this.motif = 10 + bosses.indexOf(b.kind);
    switch (b.kind) {
      case "queen":
        this.xp += b.cache * 2;
        b.cache = 0;
        this.vacuum = this.time + 3;
        break;
      case "widow": case "glacier": case "bastion":
        this.burst(b, 185, power, true);
        break;
      case "anvil": case "oracle":
        for (const q of this.hazards) this.sigils.push({ point: q, at: this.time + .2, power });
        this.hazards = [];
        break;
      case "phoenix": case "scissors": case "eclipse":
        this.charge = true;
        this.dash = 0;
        break;
      default:
        for (let i = 0; i < 10; i++) this.fire(b, i * TAU / 10, "needle", power * .3);
    }
    this.hit(b, power * 1.6);
  }
  private close(closed: NonNullable<ReturnType<typeof loop>>, lane: number, late: boolean) {
    const { points, area, turn } = closed;
    const { center, shape, axis } = pattern(points, area, turn, this.time, this.knots[lane]);
    const contains = (p: Point) => inside(p, points);
    const previous = this.knots[lane];
    this.knots[lane] = center;
    const power = (42 + Math.sqrt(area) * .43) * (1 + .4 * this.rank("knot")) *
      (1 + this.grazes * .18 + Number(late) * .6 + Number(this.flames > this.time) * .5);
    const sites = this.buildings.filter(s => !s.lit && contains(s));
    const enemies = this.bugs.filter(b => b.hp > 0 && contains(b));
    const shots = this.shots.filter(s => s.side === "enemy" && s.left > 0 && contains(s));
    const loot = this.fibers.filter(f => !f.pull && f.value && contains(f));
    const cores = this.cores.filter(contains);
    const weak = this.bugs.filter(b => {
      const core = this.weak(b);
      return core && contains(core);
    });
    const mirror = this.shadow.some(contains) ? this.caster : undefined;
    const beam = this.beam && shape === "eight";
    const rescue = this.incident?.kind === "rescue" && contains(this.incident.point);
    const slash = [offset(center, axis, -208), offset(center, axis, 208)];
    const targets = shape === "slash" ? this.bugs.filter(b => touches(b, slash[0], slash[1], b.radius + 12)) : [];
    const effective = enemies.length || shots.length || sites.length || loot.length || weak.length ||
      cores.length || mirror || beam || rescue || targets.length;
    this.mark([...points, points[0]], effective ? late ? gold : teal : geometry.indigo, 0, effective ? .48 : .22);
    if (this.has("seam")) {
      for (const b of this.bugs) if (length(this.player, b) <= 104 && !enemies.includes(b)) this.hit(b, power);
    }
    if (!effective) return;
    this.loops++;
    this.area += area;
    this.chain = this.chainLeft ? this.chain + 1 : 1;
    this.lastLoop = this.time;
    this.light = this.time + 4;
    this.grazes = 0;
    if (this.rank("borrow")) this.grace = this.time + 3;
    if (this.rank("replica")) this.repeats = { points, power, at: this.repeats?.at ?? this.time + 5 };
    if (shape === "eight") this.motif = 1;
    else if (shape === "rings") this.motif = 2;
    if (late) this.threadColor = 6;
    this.signal(late ? "late" : shape);
    if (this.incident?.kind === "rescue" && ++this.incident.progress >= 2 ||
        this.incident?.kind === "clash" &&
        enemies.some(b => b.kind === "mite") && enemies.some(b => b.kind === "dart")) {
      this.prize();
      this.incident = undefined;
    }
    if (sites.length && enemies.length) {
      this.burst(center, 154, power * 1.5, true);
      this.dash = 0;
      this.signal("resonance");
    }
    if (cores.length) this.breakCores(contains);
    if (beam) this.breakBeam();
    if (mirror && !weak.includes(mirror)) this.steal(mirror, power);
    for (const b of weak) this.steal(b, power);
    for (const f of loot) {
      f.pull = true;
      if (this.rank("greed")) f.value *= 2;
    }
    for (const s of shots) {
      s.side = "needle";
      s.stolen = true;
      s.strength = power * .64;
      s.left = 1.4;
      s.hits = 1;
      this.mark([s], teal, 14);
    }
    if (shots.length) {
      this.focus = this.time + .2;
      this.threadColor ??= 3;
      if (this.incident?.kind === "rain") this.incident.progress += shots.length;
      this.signal("steal");
    }
    // A bell clears only hostile shots. Convert the enclosed ones first.
    for (const site of sites) this.kindle(site);
    const traits = new Set<Trait>();
    for (const b of enemies) {
      const trait = variant(b.kind)?.trait;
      if (trait) traits.add(trait);
      if (b.extra) traits.add(b.extra);
      if (charges(b) && b.timer <= windup) {
        this.charge = true;
        this.dash = 0;
        this.interrupt(b);
      }
      if (b.elite && (b.kind === "scissors" || b.kind === "widow")) this.interrupt(b);
      if (!b.elite) move(b, angle(b, center), length(b, center) * .7);
      if (shape === "rings") { b.armor = false; b.stun = Math.max(b.stun, 1); }
      this.hit(b, power * (shape === "quick" ? 1.3 : 1));
    }
    if (traits.size >= 2) {
      this.fusion = [...traits].slice(0, 2);
      this.fusedUntil = this.time + 8;
      this.signal("fusion");
    }
    if (shape === "quick") this.dash = Math.max(0, this.dash - .7);
    if (shape === "slash") {
      this.mark(slash, teal, 0, .44);
      for (const b of targets) this.hit(b, power);
    }
    if (shape === "wide") {
      this.vacuum = this.time + .9;
      this.burst(center, 152, power * .55);
    }
    if (shape === "eight" || this.rank("gravity")) {
      const q = shape === "eight" ? { x: (center.x + previous.x) / 2, y: (center.y + previous.y) / 2 } : center;
      this.pulls.push({ ...q, at: this.time + 1, radius: shape === "eight" ? 185 : 133, power });
    }
    if (shape === "rings") this.sigils.push({ point: center, at: this.time + .72, power: power * 2.3 });
    if (this.mastery >= 3 && this.chain % 3 === 0) this.lightning(center, 6, power * .56);
    if (this.has("feast") && enemies.length >= 4) this.heal(1);
    if (this.has("bloom")) for (let i = 0; i < 4; i++) this.mine(points[Math.floor(i * points.length / 4)]);
    for (let i = 1; i <= this.rank("echo") + Number(this.mastery >= 6); i++) {
      this.echoes.push({ at: this.time + i * .45, points, strength: power * .65 });
    }
    this.points += (enemies.length + shots.length + 1) * Math.min(this.chain, 5) * 18;
    this.combo = enemies.length;
    if (this.chain % 3 === 0) {
      this.vacuum = Math.max(this.vacuum, this.time + .6);
      this.burst(this.player, 156, 46);
      this.points += 100;
      this.signal("surge");
    }
  }
  private trace(tail: Stitch[], p: Point, lane: number) {
    const limit = 3.1 + .8 * this.rank("silk");
    const fixed = this.rank("enduring") || this.anchor && !lane;
    if (!fixed) while (tail.length && this.time - tail[0].time > limit) tail.shift();
    if (tail.length && length(tail.at(-1)!, p) < 4) return;
    const closed = loop(tail, p);
    if (closed) {
      const late = !fixed && this.time - tail[closed.index].time >= limit - .27;
      this.close(closed, lane, late);
      if (this.rank("enduring") && !lane) this.hurt();
      if (!lane) this.anchor = undefined;
      tail.length = 0;
    }
    // Retain the remote end of a permanent thread at lower resolution.
    if (tail.length >= 192) tail.splice(0, 128, ...tail.slice(0, 128).filter((_, i) => !(i % 2)));
    tail.push({ ...copy(p), time: this.time });
  }
  private stitch() {
    this.trace(this.trail, this.player, 0);
    if (this.rank("double")) {
      const p = this.player;
      if (!this.pivot || length(this.pivot, p) > 145) {
        this.pivot = offset(p, this.facing + Math.PI / 2, 47);
        this.second = [];
      }
      this.trace(this.second, { x: 2 * this.pivot.x - p.x, y: 2 * this.pivot.y - p.y }, 1);
    }
    if (this.rank("living") && this.tick % 4 === 0) {
      for (let i = 4; i < this.trail.length - 5; i += 5) {
        const q = this.trail[i], b = this.nearest(q, 45);
        if (b) move(q, angle(q, b), Math.min(4, length(q, b)));
      }
    }
    if (this.repeats && this.time >= this.repeats.at) {
      const { points, power } = this.repeats;
      this.echoes.push({ points, strength: power, at: this.time });
      this.repeats.at += 5;
    }
    for (const pulse of this.pulls) {
      if (pulse.at <= this.time) this.burst(pulse, pulse.radius, pulse.power);
      else for (const b of this.bugs) if (!b.elite && length(b, pulse) < pulse.radius) {
        move(b, angle(b, pulse), length(b, pulse) * .14);
      }
    }
    this.pulls = this.pulls.filter(q => q.at > this.time);
    if (this.fusedUntil > this.time && this.tick % HZ === 0) {
      for (const trait of this.fusion) {
        switch (trait) {
          case "armored": this.grace = this.time + 1; break;
          case "nurse": if (this.tick % (3 * HZ) === 0) this.heal(1); break;
          case "barbed": this.burst(this.player, 128, 46); break;
          case "hunter": this.lightning(this.player, 4, 32); break;
          case "spawn": this.fire(this.player, this.facing, "return", 70); break;
          case "sapper": this.mine(this.player); break;
        }
      }
    }
  }
  private evade(from: Point) {
    if (this.has("wake")) this.mine(from);
    const p = this.player;
    if (this.back) { Object.assign(p, this.back); this.back = undefined; }
    else {
      move(p, this.facing, 94);
      if (this.rank("reverse")) this.back = copy(from);
    }
    this.mark([from, p], teal);
    let perfect = this.hazards.some(h => h.ends - this.time <= .15 && length(h, from) <= h.radius);
    for (const b of this.bugs) {
      if (charges(b) && b.timer <= 4 && touches(b, from, p, b.radius + 14)) perfect = true;
    }
    if (this.charge) {
      const end = offset(p, angle(from, p), 220);
      this.mark([from, end], gold, 0, .44);
      for (const b of this.bugs) if (touches(b, from, end, b.radius + 25)) this.hit(b, 214, true);
      this.charge = false;
    }
    for (const shot of this.shots) {
      if (shot.side !== "enemy" || !touches(shot, from, p, 19)) continue;
      if (length(shot, from) <= 31) perfect = true;
      shot.left = 0;
      this.drop(shot, 2);
      this.points += 35;
      this.mark([shot], gold, 28);
      if (this.incident?.kind === "rain") this.incident.progress++;
      this.signal("thread");
    }
    this.immune = Math.max(this.immune, .4);
    this.dash = perfect ? .36 : this.cooldown;
    if (perfect) {
      this.focus = this.time + .43;
      this.threadColor = 6;
      this.points += 90;
      if (this.rank("borrow")) this.grace = this.time + 3;
      this.signal("perfect");
    }
    if (this.has("crossfire")) this.grid(p);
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
    const from = copy(this.player);
    const speed = direction === undefined ? 0 : (151 + this.rank("step") * 16) / HZ;
    if (direction !== undefined) this.facing = direction;
    const glide = this.terrain("frost") ? .66 : 0;
    this.drift.x = glide * this.drift.x + (1 - glide) * Math.cos(this.facing) * speed;
    this.drift.y = glide * this.drift.y + (1 - glide) * Math.sin(this.facing) * speed;
    this.player.x = Math.fround(this.player.x + this.drift.x);
    this.player.y = Math.fround(this.player.y + this.drift.y);
    if (this.terrain("delta")) {
      this.current = Math.floor(this.time / 5) * 1.75 + this.seed % 6;
      move(this.player, this.current, 22 / HZ);
    }
    const dashed = dash && !this.dash;
    if (dashed) this.evade(from);
    this.fieldStep(from, dashed);
    this.bossStep(from, dashed);
    this.stitch();
    this.hazardsStep();
    this.network();
    this.attack();
    this.projectiles();
    this.enemies();
    this.loot();
    if (!this.chainLeft) this.chain = 0;
    if (this.tick === 1 || this.tick % (4 * HZ) === 0 || this.done || this.routes.length) {
      const { x, y } = this.player;
      const pick = this.area ? Math.min(100, Math.sqrt(this.area) * .5) :
        50 + 28 * Math.sin(x / 90) + 22 * Math.cos(y / 87);
      if (this.picks.length === 70) { this.picks.shift(); this.yarns.shift(); this.motifs.shift(); }
      this.picks.push(Math.round(pick));
      this.yarns.push(this.threadColor ?? (this.area ? 1 : this.color));
      this.motifs.push(this.motif || (this.rank("double") ? 3 : 0));
      this.motif = 0;
      this.threadColor = undefined;
      this.area = 0;
    }
    // Settle full bars before offering a fork, including the option to finish.
    if (this.reward && !this.choosing && !this.done) {
      this.reward = false;
      if (relics.filter(s => !this.rank(s)).length >= 3) this.offer(true);
    }
    if (this.level === 45 && this.xp >= this.goal) {
      const bars = Math.floor(this.xp / this.goal);
      this.xp %= this.goal;
      this.heal(bars);
      this.mastery += bars;
      this.points += 200 * bars;
    } else if (!this.choosing && !this.done && this.xp >= this.goal) {
      this.xp -= this.goal;
      this.level++;
      this.offer([5, 12, 21, 32, 41].includes(this.level));
    }
  }
}

// One character per decision. Keep full games through three acts. Very long
// runs roll over at a gate so playback never needs unbounded input history.
export const ROLL_OVER = 24000;
export interface Tape { seed: number; moves: string; gate?: Gate; day?: number }
interface RecordRun extends Tape { points: number }
export interface Shelf {
  round?: Tape; best?: RecordRun; daily?: RecordRun;
  pieces: Piece[]; record: number; sound: boolean; dock: boolean;
}
export function daySeed(day: number) {
  return Math.imul(day, 0x9e3779b1) >>> 0;
}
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
    if (code === REDRAW && game.rerolls && !rare(game.choices[0])) game.redraw();
    else if (game.choices[code - SELECT]) game.choose(code - SELECT);
    else return false;
  } else {
    if (code < 0 || code >= 2 * (directions + 1)) return false;
    const aim = code % (directions + 1);
    game.step(aim === directions ? undefined : aim * TAU / directions, code > directions);
  }
  return true;
}

const clothFields = ["seed", "points", "picks", "yarns", "motifs"];
const gateFields = [...clothFields, "act", "tick", "level", "mastery", "spent", "route", "recent", "build", "color",
  "hp", "xp", "kills", "loops", "captured", "spools", "rerolls"];
function fields(value: object, allowed: string[]) {
  return Object.keys(value).every(key => allowed.includes(key));
}

export function readShelf(raw: string | null, earlier = false): Shelf {
  if (raw === null) return { pieces: [], record: 0, sound: false, dock: true };
  if (raw.length > 240000) throw new Error("Invalid album");
  const data: Shelf = JSON.parse(raw);
  const { pieces, record, sound, dock } = data;
  const { round, best, daily } = earlier ? {} : data;
  if (!earlier && !fields(data, ["pieces", "record", "sound", "dock", "round", "best", "daily"])) {
    throw new Error("Unknown album fields");
  }
  const valid = (n: number, limit = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(n) && n >= 0 && n <= limit;
  const cloth = (piece: Piece) =>
    valid(piece.seed, 0xffffffff) && valid(piece.points, Number.MAX_SAFE_INTEGER) &&
    Array.isArray(piece.picks) && Array.isArray(piece.yarns) && piece.picks.length > 0 && piece.picks.length <= 70 &&
    piece.picks.length === piece.yarns.length && piece.picks.every(n => valid(n, 100)) &&
    piece.yarns.every(n => valid(n, 6)) && (piece.motifs === undefined || Array.isArray(piece.motifs) &&
      piece.motifs.length === piece.picks.length && piece.motifs.every(n => valid(n, 33)));
  if (!Array.isArray(pieces) || pieces.length > KEEP || !valid(record) ||
    !pieces.every(piece => cloth(piece) && (earlier || fields(piece, clothFields))) ||
    typeof dock !== "boolean" || typeof sound !== "boolean" ||
    !earlier && record > 0 && best === undefined || best !== undefined && best.points !== record ||
    daily !== undefined && (daily.day === undefined || !valid(daily.points) || daily.points > record)) {
    throw new Error("Invalid run");
  }
  for (const tape of [round, best, daily]) {
    if (tape === undefined) continue;
    if (!fields(tape, tape === round ? ["seed", "moves", "gate", "day"] : ["seed", "moves", "gate", "day", "points"]) ||
      !valid(tape.seed, 0xffffffff) || typeof tape.moves !== "string" || tape.moves.length > ROLL_OVER + 5000 ||
      tape.day !== undefined && (!valid(tape.day, 1e7) || tape.seed !== daySeed(tape.day))) {
      throw new Error("Invalid tape");
    }
    if (tape.gate === undefined) continue;
    const g = tape.gate, { realm, ruler, shrine, peril } = g.route;
    const owned = Object.keys(g.build) as Skill[];
    if (!fields(g, gateFields) || !fields(g.route, ["realm", "ruler", "shrine", "peril"]) ||
      !cloth(g) || g.seed !== tape.seed || !valid(g.act, 1e8) || g.act < 3 ||
      !valid(g.color, 5) || !valid(g.tick, g.act * LIMIT * HZ) || g.tick < FINAL * HZ ||
      !realms.includes(realm) ||
      !(rulers[realm] as readonly Ruler[]).includes(ruler) || shrines[realms.indexOf(realm)] !== shrine ||
      typeof peril !== "boolean" || !Array.isArray(g.recent) || g.recent.length !== 3 || g.recent[2] !== realm ||
      new Set(g.recent).size !== 3 || !g.recent.every(key => realms.includes(key)) ||
      !owned.every(k => skills.includes(k) && (rare(k) ? g.build[k] === 1 : [1, 2, 3].includes(rank(g.build, k)))) ||
      !g.build.needle || owned.filter(k => weapons.has(k)).length > 6 ||
      owned.reduce((sum, k) => sum + rank(g.build, k), 0) > 45 + relics.length ||
      !g.level || !valid(g.level, 45) || typeof g.spent !== "boolean" || !g.motifs ||
      !valid(g.hp, maxHealth(g.build)) || !g.hp || !valid(g.spools, g.act) ||
      !valid(g.rerolls, 3 + g.act * 4) || !valid(g.xp, 5000) ||
      // Leave safe integer headroom for rewards earned after the checkpoint.
      ![g.points, g.mastery, g.loops, g.kills, g.captured].every(n => valid(n, Number.MAX_SAFE_INTEGER / 2))) {
      throw new Error("Invalid gate");
    }
  }
  // Keep the existing save format, but layout now follows the device's available space.
  return { pieces, record, sound, dock: true, round, best, daily };
}

export function shelfContent(raw: string) {
  return JSON.stringify(readShelf(raw), (field, value) => {
    // A gate restores weapon attacks in acquisition order.
    if (field === "build" || !value || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
  });
}

// Receiving a save replaces the local records. Require the active tape to
// resume and completed tapes to reproduce their scores before committing.
export async function validateReplays(
  { round, daily, best }: Pick<Shelf, "round" | "daily" | "best">, active = () => true,
) {
  // A daily high score can occupy both record slots.
  if (best && daily && JSON.stringify(best) === JSON.stringify(daily)) daily = undefined;
  let resumed: Rush | undefined;
  let start = performance.now();
  for (const tape of [round, daily, best]) {
    if (!tape) continue;
    const game = new Rush(tape.seed, tape.gate);
    for (let i = 0; i < tape.moves.length; i++) {
      if (!apply(game, tape.moves.charCodeAt(i) - 48)) throw new Error("Invalid replay");
      if (performance.now() - start >= 6) {
        await new Promise(resolve => setTimeout(resolve, 0));
        if (!active()) throw new DOMException("Replay cancelled", "AbortError");
        start = performance.now();
      }
    }
    if (tape === round ? game.done : !game.done || !("points" in tape) || game.points !== tape.points) {
      throw new Error("Inconsistent replay result");
    }
    if (tape === round) resumed = game;
  }
  return resumed;
}
