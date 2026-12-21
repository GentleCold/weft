import { createMemo, createSignal, For, onSettled, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

// Every project in the sidebar shares the same scroll root. Keep one
// observer per root even if hundreds of small projects are expanded.
const observers = new WeakMap<Element, IntersectionObserver>();
const nearby = new WeakMap<Element, (show: boolean) => void>();

function watch(part: HTMLElement, scroller: string, show: (visible: boolean) => void) {
  const root = part.closest(scroller);
  if (!root) return show(true);
  let observer = observers.get(root);
  if (!observer) {
    observer = new IntersectionObserver((entries) => {
      for (const entry of entries) nearby.get(entry.target)?.(entry.isIntersecting);
    }, { root, rootMargin: "720px 0px" });
    observers.set(root, observer);
  }
  nearby.set(part, show);
  observer.observe(part);
  return () => {
    observer.unobserve(part);
    nearby.delete(part);
  };
}

// Keep the scroll geometry and the selected, focused and moving groups.
// The container supplies the row height and is the observer's scroll root.
// Pass the list as an accessor so reordering updates the keyed rows in place.
export function WindowRows<T>(props: {
  items: T[]; chosen: number; moving?: number; scroller: string; grouped?: boolean;
  render: (rows: () => T[]) => JSX.Element;
}): JSX.Element {
  const size = 16;
  const ranges = createMemo(() => Array.from({ length: Math.ceil(props.items.length / size) }, (_, i) => i * size));
  return (
    <Show when={props.grouped || props.items.length > 80} fallback={props.render(() => props.items)}>
      <For each={ranges()}>{(start) => {
        let part!: HTMLDivElement;
        const [near, setNear] = createSignal(start === 0 && !untrack(() => props.grouped));
        const [focus, setFocus] = createSignal(false);
        const list = createMemo(() => props.items.slice(start, start + size));
        const contains = (at?: number) => at !== undefined && at >= start && at < start + size;
        onSettled(() => watch(part, props.scroller, setNear));
        return (
          <div ref={part} class="row-group" style={{ "--count": list().length }}
            onFocusIn={() => setFocus(true)} onFocusOut={() => setFocus(false)}>
            <Show when={near() || focus() || contains(props.chosen) || contains(props.moving)}>
              {props.render(list)}
            </Show>
          </div>
        );
      }}</For>
    </Show>
  );
}
