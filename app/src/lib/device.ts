// What this device is. None of it changes while the app runs, but what its
// user asked of it.

/** True in the Tauri shell; false in a browser, during development. */
export const inTauri = "__TAURI_INTERNALS__" in window;

/** True on a phone, where a push to the system can stand in for the app. */
export const ios = /iPhone|iPad|iPod/i.test(navigator.userAgent) ||
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
export const android = /Android/i.test(navigator.userAgent);
export const phone = ios || android;

/** True on a Mac, whose keyboard has Cmd where others have Ctrl. */
export const mac = !ios && /Mac/i.test(navigator.platform);

/** True where a finger points and the keyboard is on the screen. */
export const touch = window.matchMedia("(pointer: coarse)").matches;

/** Says whether the user asked for less motion; they can change their mind
 *  while the app runs. */
export const calm = window.matchMedia("(prefers-reduced-motion: reduce)");

export function followKeyboard(visible: (height: number, typing: boolean) => void): void | (() => void) {
  const viewport = window.visualViewport;
  if (!viewport || (!phone && !touch)) return;
  const root = document.documentElement;
  let frame = 0;
  let width = window.innerWidth;
  let full = window.innerHeight;
  const measure = () => {
    frame = 0;
    if (Math.abs(viewport.scale - 1) > 0.02 || !viewport.height) return;
    const height = Math.floor(viewport.height);
    const top = Math.max(0, Math.round(viewport.offsetTop));
    // Some WebViews shrink both viewports. Keep the pre-keyboard height
    // while a text field has focus, and reset it on rotation.
    const focused = document.activeElement;
    const editing = focused?.matches("input, textarea, [contenteditable=true]");
    if (!editing || width !== window.innerWidth) full = window.innerHeight;
    width = window.innerWidth;
    full = Math.max(full, window.innerHeight);
    const keyboard = full - height > 80;
    visible(height, keyboard && !!focused?.closest(".panes"));
    root.style.setProperty("--visible-height", `${height}px`);
    root.style.setProperty("--visible-top", `${top}px`);
    root.toggleAttribute("data-keyboard", keyboard);
  };
  const schedule = () => { frame ||= requestAnimationFrame(measure); };
  measure();
  viewport.addEventListener("resize", schedule);
  viewport.addEventListener("scroll", schedule);
  window.addEventListener("resize", schedule);
  window.addEventListener("pageshow", schedule);
  document.addEventListener("focusin", schedule);
  document.addEventListener("focusout", schedule);
  return () => {
    cancelAnimationFrame(frame);
    viewport.removeEventListener("resize", schedule);
    viewport.removeEventListener("scroll", schedule);
    window.removeEventListener("resize", schedule);
    window.removeEventListener("pageshow", schedule);
    document.removeEventListener("focusin", schedule);
    document.removeEventListener("focusout", schedule);
    root.style.removeProperty("--visible-height");
    root.style.removeProperty("--visible-top");
    root.removeAttribute("data-keyboard");
  };
}
