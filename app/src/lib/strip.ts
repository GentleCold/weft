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
  axis: "horizontal" | "vertical" = "horizontal",
): void {
  const reveal = () => {
    const strip = container();
    const tab = target();
    if (!tab) return;
    const vertical = axis === "vertical";
    const scroll = vertical ? "scrollTop" : "scrollLeft";
    const start = (vertical ? tab.offsetTop : tab.offsetLeft) - strip[scroll];
    const end = start + (vertical ? tab.offsetHeight - strip.clientHeight : tab.offsetWidth - strip.clientWidth);
    if (start < 0) strip[scroll] += start;
    else if (end > 0) strip[scroll] += end;
  };
  onSettled(() => {
    const watch = new ResizeObserver(reveal);
    watch.observe(container());
    return () => watch.disconnect();
  });
  createEffect(source, () => {
    const frame = requestAnimationFrame(reveal);
    return () => cancelAnimationFrame(frame);
  });
}
