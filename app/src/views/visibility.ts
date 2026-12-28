// One observer for thumbnails across messages, previews and the file panel.
// A hidden pane releases pending reads without losing already loaded images.
import { createSignal, onCleanup } from "solid-js";

/** Larger attachments wait for an explicit request before fetching their bytes. */
export const PREVIEW_LIMIT = 4 << 20;

const targets = new WeakMap<Element, (visible: boolean) => void>();
let observer: IntersectionObserver | undefined;

export function observePreview(element: Element, change: (visible: boolean) => void) {
  observer ??= new IntersectionObserver((entries) => {
    for (const entry of entries) targets.get(entry.target)?.(entry.isIntersecting);
  }, { rootMargin: "240px", scrollMargin: "240px" } as IntersectionObserverInit);
  targets.set(element, change);
  observer.observe(element);
  return () => {
    observer?.unobserve(element);
    targets.delete(element);
  };
}

export function previewVisibility() {
  const [visible, setVisible] = createSignal(false);
  let stop: (() => void) | undefined;
  onCleanup(() => stop?.());
  return { visible, ref(element: Element) {
    stop?.();
    stop = observePreview(element, setVisible);
  } };
}
