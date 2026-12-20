/** Use a vertical wheel on an overflowing strip without intercepting trackpad pans or zoom. */
export function scrollStrip(event: WheelEvent & { currentTarget: HTMLElement }): void {
  const strip = event.currentTarget;
  if (event.ctrlKey || event.deltaX || !event.deltaY || strip.scrollWidth <= strip.clientWidth) return;
  event.preventDefault();
  strip.scrollLeft += event.deltaY * (event.deltaMode === 1 ? 16 : 1);
}

/** Handles drag directly. Only panning selectable code requires Space. */
export function captureDrag(element: HTMLElement, event: PointerEvent, cancel: () => void, space = false): boolean {
  const held = () => !space || document.documentElement.hasAttribute("data-space");
  const id = event.pointerId;
  if (event.button !== 0 || (event.pointerType !== "touch" && !held())) {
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
  // Moving focus to the handle blurs its sibling before pointer capture starts.
  window.addEventListener("blur", release, { signal: listeners.signal });
  if (space) window.addEventListener("keyup", (key) => { if (key.code === "Space") release(); }, options);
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
        (event.target as Element)?.closest?.(
          "input, textarea, button, summary, a, video, [contenteditable], .term, .scrim",
        )) return;
    const readers = document.querySelectorAll(
      ".dock:not([hidden]) .dock-view:not([hidden]) .dock-scroll:not([data-kind=image], [data-kind=video])",
    );
    if (![...readers].some((area) => area.getClientRects().length &&
      (area.contains(event.target as Node) || area.matches(":hover")))) return;
    event.preventDefault();
    root.setAttribute("data-space", "");
  };
  const reset = () => {
    root.removeAttribute("data-ctrl");
    root.removeAttribute("data-space");
  };
  window.addEventListener("keydown", update, options);
  window.addEventListener("keyup", update, options);
  window.addEventListener("blur", reset, { signal: listeners.signal });
  window.addEventListener("contextmenu", (event) => {
    if (event.ctrlKey && (event.target as Element)?.closest(".dock-scroll")) {
      event.preventDefault();
    }
  }, options);
  return () => { listeners.abort(); reset(); };
}
