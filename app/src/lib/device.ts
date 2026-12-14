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
