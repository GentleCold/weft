// Whether anyone is in front of this device. The hub is told (state/hub.ts)
// and notifies the devices in use; a session is marked read only by a
// device someone is at.

import { createSignal } from "solid-js";

/** The user still counts as being here this long after the last touch. */
const IDLE_AFTER = 120_000;

/** True while the user is at this device: the app is in front, has the
 *  focus and was touched lately. An open window alone does not count, or a
 *  session would be read by an empty chair. */
const [present, setPresent] = createSignal(false);
export { present };

const presenceListeners: (() => void)[] = [];
/** Calls `listener` whenever the user arrives at or leaves this device. */
export function onPresence(listener: () => void): void {
  presenceListeners.push(listener);
}

let focused = document.hasFocus();
let touched = Date.now();
let here = false;
let idleTimer: number | undefined;

/** `present` as a plain value, right even in the moment it changes. */
export const atDevice = (): boolean => here;

function checkPresence(): void {
  const rest = touched + IDLE_AFTER - Date.now();
  const now = document.visibilityState === "visible" && focused && rest > 0;
  window.clearTimeout(idleTimer);
  if (now) idleTimer = window.setTimeout(checkPresence, rest);
  if (now === here) return;
  here = now;
  setPresent(now);
  for (const listener of presenceListeners) listener();
}

/** The user did something in the app, which also proves it has the focus. */
function touch(): void {
  touched = Date.now();
  focused = true;
  if (!here) checkPresence();
}

for (const event of ["pointerdown", "pointermove", "keydown", "wheel", "touchstart"]) {
  window.addEventListener(event, touch, { passive: true, capture: true });
}
window.addEventListener("focus", touch);
window.addEventListener("blur", () => {
  focused = false;
  checkPresence();
});
// Coming to the front is something the user did; going to the back ends it.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") touch();
  else checkPresence();
});
checkPresence();
