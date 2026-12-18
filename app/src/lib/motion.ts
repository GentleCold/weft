// Read final pane positions once per layout change. Translate the existing
// surfaces and reveal new space without scaling text or resizing editors
// on every frame. Offsets ignore an animation already in progress.
export function paneMotion(selector: string) {
  const preference = matchMedia("(prefers-reduced-motion: no-preference)");
  const playing = new WeakMap<HTMLElement, Animation>();
  type Box = { x: number; y: number; w: number; h: number };
  let prior = new Map<HTMLElement, Box>();
  return (root: HTMLElement) => {
    const previous = prior;
    prior = new Map();
    if (!root?.isConnected || !preference.matches || root.querySelector(".pane-line.dragging")) return;
    for (const pane of root.querySelectorAll<HTMLElement>(selector)) {
      const w = pane.offsetWidth, h = pane.offsetHeight;
      if (w && h) prior.set(pane, { x: pane.offsetLeft, y: pane.offsetTop, w, h });
    }
    for (const [pane, box] of prior) {
      const from = previous.get(pane);
      if (!from) continue;
      const dx = from.x - box.x, dy = from.y - box.y;
      if (!dx && !dy && from.w === box.w && from.h === box.h) continue;
      playing.get(pane)?.cancel();
      const right = Math.max(0, box.w - from.w);
      const bottom = Math.max(0, box.h - from.h);
      const travel = (n: number) => Math.min(72, Math.max(-72, n));
      playing.set(pane, pane.animate([
        { translate: travel(dx) + "px " + travel(dy) + "px", opacity: .76,
          clipPath: `inset(0 ${Math.min(right, 72)}px ${Math.min(bottom, 72)}px 0 round 12px)` },
        { translate: "0px 0px", opacity: 1, clipPath: "inset(0 round 12px)" },
      ], { duration: 190, easing: "cubic-bezier(.2,.75,.25,1)" }));
    }
  };
}
