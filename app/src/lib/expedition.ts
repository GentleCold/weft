// A weapon's silhouette describes its reach. The smaller stamp describes
// what happens on impact. Both are also used by the field guide.
export const forms = ["lance", "fan", "meteor", "relay", "wake", "spokes", "seal"] as const;
export const dyes = ["rime", "cinder", "tide", "blight", "volt", "quartz"] as const;
export type Form = typeof forms[number];
export type Dye = typeof dyes[number];
export type Weapon = `${Form}_${Dye}`;
export const arms = forms.flatMap(form => dyes.map(dye => `${form}_${dye}` as const));
export const catalysts = {
  rime: "scope", cinder: "power", tide: "magnet", blight: "silk", volt: "haste", quartz: "crit",
} as const;
export const arsenal = new Map(arms.map((key, i) => {
  const dye = dyes[i % dyes.length], form = forms[Math.floor(i / dyes.length)];
  return [key, { form, dye, catalyst: catalysts[dye] }] as const;
}));

export const insects = [
  "mite", "dart", "split", "gnat", "shear", "archer", "shell", "moth", "bloom", "leech", "guard", "brood",
] as const;
export type Insect = typeof insects[number];
export const traits = ["armored", "barbed", "nurse", "hunter", "spawn", "sapper"] as const;
export type Trait = typeof traits[number];
export const realms = ["grove", "kiln", "delta", "frost", "ruins", "dusk"] as const;
export type Realm = typeof realms[number];
export const shrines = ["well", "forge", "bell", "tower", "gate", "vault"] as const;
export type Shrine = typeof shrines[number];

// Each row pairs the six traits with different local hosts, in trait order.
export const fauna = {
  grove: ["mite", "moth", "split", "gnat", "archer", "shear"],
  kiln: ["dart", "shell", "guard", "mite", "bloom", "leech"],
  delta: ["moth", "leech", "brood", "archer", "guard", "gnat"],
  frost: ["gnat", "shear", "shell", "moth", "split", "dart"],
  ruins: ["archer", "guard", "mite", "dart", "shear", "bloom"],
  dusk: ["split", "brood", "leech", "bloom", "shell", "moth"],
} as const satisfies Record<Realm, readonly Insect[]>;
export const rulers = {
  grove: ["spindle", "queen"], kiln: ["anvil", "phoenix"], delta: ["siren", "nautilus"],
  frost: ["scissors", "glacier"], ruins: ["bastion", "oracle"], dusk: ["eclipse", "widow"],
} as const;
export type Ruler = typeof rulers[Realm][number];
export const bosses: Ruler[] = realms.flatMap(key => [...rulers[key]]);
export type Variant = `${Realm}_${Trait}`;
export const variants = realms.flatMap(realm => traits.map((trait, i) =>
  ({ key: `${realm}_${trait}` as const, realm, host: fauna[realm][i], trait })));
export type Kind = Insect | Variant | Ruler;
export const enemies: Kind[] = [...insects, ...variants.map(v => v.key), ...bosses];
const local = new Map<Kind, typeof variants[number]>(variants.map(v => [v.key, v]));
export const variant = (kind: Kind) => local.get(kind);
export const species = (kind: Kind) => variant(kind)?.host ?? kind as Insect | Ruler;
export const isBoss = (kind: Kind): kind is Ruler => bosses.includes(kind as Ruler);

export interface Route { realm: Realm; ruler: Ruler; shrine: Shrine; peril: boolean }
export function crossroads(visited: Realm[], roll: () => number): Route[] {
  const pool = realms.filter(realm => !visited.includes(realm));
  return [false, true].map(peril => {
    const [realm] = pool.splice(Math.floor(roll() * pool.length), 1);
    return { realm, ruler: rulers[realm][roll() < .5 ? 0 : 1], shrine: shrines[realms.indexOf(realm)], peril };
  });
}

// Cosmetic only. Changing the terrain must never advance the combat RNG.
export function terrain(seed: number, act: number) {
  return (seed % 6 + act) % 6;
}
