// Derive a consistent colour from the project identity.
const dyes = ["#465c92", "#29716a", "#b45d43", "#795996", "#a36c27", "#387898", "#984f70", "#607c46"];

export function fabric(id: string): string {
  let seed = 0;
  for (const char of id) seed = (Math.imul(seed, 31) + char.charCodeAt(0)) >>> 0;
  return dyes[seed % dyes.length];
}

// Use the Hub's random slot so renaming or moving a thread never recolours it.
const inks = ["#4d6690", "#59817b", "#766495", "#46808f", "#98615f", "#57648a",
  "#7f6683", "#417967", "#496fa0", "#85698c", "#6a715c"];
export const threadColor = (slot: number) => inks[slot % inks.length];
