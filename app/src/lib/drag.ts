/** A mouse selects text by default. Touch still has direct manipulation. */
export function captureDrag(element: HTMLElement, event: PointerEvent, cancel: () => void, space = false): boolean {
  const held = (e: PointerEvent) => space ? document.documentElement.hasAttribute("data-space") : e.ctrlKey;
  const id = event.pointerId;
  if (event.button !== 0 || (event.pointerType !== "touch" && !held(event))) {
    // A pen may have implicit capture before this handler runs.
    if (element.hasPointerCapture(id)) element.releasePointerCapture(id);
    return false;
  }
  element.setPointerCapture(id);
  if (event.pointerType === "touch") return true;

  const listeners = new AbortController();
  const options = { signal: listeners.signal, capture: true };
  const release = () => {
    if (element.hasPointerCapture(id)) element.releasePointerCapture(id);
    // lostpointercapture may be deferred until the next pointer event.
    listeners.abort();
    cancel();
  };
  window.addEventListener("blur", release, options);
  window.addEventListener("keyup", (key) => { if (space ? key.code === "Space" : !key.ctrlKey) release(); }, options);
  const check = (move: PointerEvent) => {
    if (move.pointerId === id && !held(move)) release();
  };
  window.addEventListener("pointermove", check, options);
  window.addEventListener("pointerup", check, options);
  window.addEventListener("pointercancel", (cancel) => {
    if (cancel.pointerId === id) release();
  }, options);
  window.addEventListener("lostpointercapture", (lost) => {
    if (lost.pointerId === id) listeners.abort();
  }, options);
  return true;
}

export function dragHints(): () => void {
  const root = document.documentElement;
  const listeners = new AbortController();
  const options = { signal: listeners.signal, capture: true };
  const update = (event: KeyboardEvent) => {
    root.toggleAttribute("data-ctrl", event.ctrlKey || event.metaKey);
    if (event.code !== "Space") return;
    if (event.type === "keyup") return root.removeAttribute("data-space");
    if (event.isComposing || event.metaKey || event.ctrlKey || event.altKey ||
        (event.target as Element)?.closest?.("input, textarea, button, summary, a, [contenteditable], .term, .scrim")) return;
    const viewer = document.querySelector(".dock-view:not([hidden]) .dock-scroll:not([data-kind=image])");
    if (!viewer || !(viewer.contains(event.target as Node) || viewer.matches(":hover"))) return;
    event.preventDefault();
    root.setAttribute("data-space", "");
  };
  const reset = () => {
    root.removeAttribute("data-ctrl");
    root.removeAttribute("data-space");
  };
  window.addEventListener("keydown", update, options);
  window.addEventListener("keyup", update, options);
  window.addEventListener("blur", reset, options);
  window.addEventListener("contextmenu", (event) => {
    if (event.ctrlKey && (event.target as Element)?.closest(".dock-scroll, .project-grip, .pane-line, .zoom")) {
      event.preventDefault();
    }
  }, options);
  return () => { listeners.abort(); reset(); };
}
