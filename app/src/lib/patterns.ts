// Derive a consistent thread colour from the project identity.
const dyes = ["#465c92", "#29716a", "#b45d43", "#795996", "#a36c27", "#387898", "#984f70", "#607c46"];

export function fabric(id: string): string {
  let seed = 0;
  for (const char of id) seed = (Math.imul(seed, 31) + char.charCodeAt(0)) >>> 0;
  return dyes[seed % dyes.length];
}
