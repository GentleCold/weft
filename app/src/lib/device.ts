// What this device is. None of it changes while the app runs, but what its
// user asked of it.

/** True in the Tauri shell; false in a browser, during development. */
export const inTauri = "__TAURI_INTERNALS__" in window;

/** True on a phone, where a push to the system can stand in for the app. */
export const ios = /iPhone|iPad|iPod/i.test(navigator.userAgent) ||
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
export const phone = ios || /Android/i.test(navigator.userAgent);

/** True on a Mac, whose keyboard has Cmd where others have Ctrl. */
export const mac = !ios && /Mac/i.test(navigator.platform);

/** True where a finger points and the keyboard is on the screen. */
export const touch = window.matchMedia("(pointer: coarse)").matches;

/** Says whether the user asked for less motion; they can change their mind
 *  while the app runs. */
export const calm = window.matchMedia("(prefers-reduced-motion: reduce)");

export function followKeyboard(): void | (() => void) {
  const viewport = window.visualViewport;
  if (!viewport || (!phone && !touch)) return;
  const root = document.documentElement;
  let frame = 0;
  const measure = () => {
    frame = 0;
    if (Math.abs(viewport.scale - 1) > 0.02 || !viewport.height) return;
    const height = Math.floor(viewport.height);
    const top = Math.max(0, Math.round(viewport.offsetTop));
    root.style.setProperty("--visible-height", `${height}px`);
    root.style.setProperty("--visible-top", `${top}px`);
    root.toggleAttribute("data-keyboard", window.innerHeight - height > 80);
  };
  const schedule = () => { frame ||= requestAnimationFrame(measure); };
  measure();
  viewport.addEventListener("resize", schedule);
  viewport.addEventListener("scroll", schedule);
  window.addEventListener("resize", schedule);
  window.addEventListener("pageshow", schedule);
  return () => {
    cancelAnimationFrame(frame);
    viewport.removeEventListener("resize", schedule);
    viewport.removeEventListener("scroll", schedule);
    window.removeEventListener("resize", schedule);
    window.removeEventListener("pageshow", schedule);
    root.style.removeProperty("--visible-height");
    root.style.removeProperty("--visible-top");
    root.removeAttribute("data-keyboard");
  };
}
