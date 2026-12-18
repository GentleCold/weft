// The rail scrolls in CSS pixels. A tick owns one whole row, including
// the space halfway to its neighbours.
export function railIndex(count: number, pitch: number, y: number) {
  return Math.max(0, Math.min(count - 1, Math.floor(y / pitch)));
}

export function railWindow(count: number, pitch: number, height: number, top: number) {
  // Leave a screen on both sides for fast trackpad and touch scrolling.
  const start = railIndex(count, pitch, top - height);
  const end = Math.min(count, Math.ceil((top + height * 2) / pitch));
  return Array.from({ length: end - start }, (_, i) => start + i);
}

export function revealTick(count: number, pitch: number, height: number, top: number, index: number) {
  const y = index * pitch;
  if (y >= top && y + pitch <= top + height) return top;
  const middle = y - Math.floor(height / pitch / 2) * pitch;
  return Math.max(0, Math.min(count * pitch - height, middle));
}
