// A field above a list of buttons, used from the keyboard: the arrows walk
// the buttons, Enter in the field takes the first.

/** Handles a key pressed in `field` or in the list `rows` holds. */
export function walk(event: KeyboardEvent, field: HTMLElement, rows: HTMLElement): void {
  const all = [...rows.querySelectorAll<HTMLButtonElement>("button")];
  if (event.key === "Enter" && event.target === field && !event.isComposing) all[0]?.click();
  const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
  if (!step) return;
  event.preventDefault();
  const at = all.indexOf(document.activeElement as HTMLButtonElement) + step;
  (all[at] ?? (at < 0 ? field : all.at(-1)))?.focus();
}
