import { createEffect, onSettled } from "solid-js";

/** Use a vertical wheel on an overflowing strip without intercepting trackpad pans or zoom. */
export function scrollStrip(event: WheelEvent & { currentTarget: HTMLElement }): void {
  const strip = event.currentTarget;
  if (event.ctrlKey || event.deltaX || !event.deltaY || strip.scrollWidth <= strip.clientWidth) return;
  event.preventDefault();
  strip.scrollLeft += event.deltaY * (event.deltaMode === 1 ? 16 : 1);
}

/** Resize also covers a compact sidebar expanding again after it lost its scroll position. */
export function revealSelection(
  container: () => HTMLElement, target: () => HTMLElement | null, source: () => unknown,
  resizeTarget = container,
): void {
  const reveal = () => {
    const strip = container();
    const tab = target();
    if (!tab) return;
    const left = tab.offsetLeft - strip.scrollLeft;
    const right = left + tab.offsetWidth - strip.clientWidth;
    if (left < 0) strip.scrollLeft += left;
    else if (right > 0) strip.scrollLeft += right;
  };
  onSettled(() => {
    const watch = new ResizeObserver(reveal);
    watch.observe(resizeTarget());
    return () => watch.disconnect();
  });
  createEffect(source, () => {
    const frame = requestAnimationFrame(reveal);
    return () => cancelAnimationFrame(frame);
  });
}
