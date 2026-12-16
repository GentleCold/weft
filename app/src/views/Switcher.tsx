// The current surface stays in place while the reader peeks at the rest.
// Hover never takes keyboard focus or adds an entry to the phone's history.
import { createEffect, createSignal, onCleanup, Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import { menuLayer } from "../state/back";
import { Icon } from "./ui";

export function Switcher(props: {
  label: string;
  title?: string;
  trigger: JSX.Element;
  children: (dismiss: () => void) => JSX.Element;
}): JSX.Element {
  const [state, setState] = createSignal<"peek" | "open" | null>(null);
  let root!: HTMLDivElement;
  let toggle!: HTMLButtonElement;
  let list!: HTMLDivElement;
  let timer: number | undefined;
  const cancel = () => window.clearTimeout(timer);
  onCleanup(cancel);
  const dismiss = () => {
    cancel();
    if (list?.contains(document.activeElement)) toggle.focus({ preventScroll: true });
    setState(null);
  };
  // Keep close buttons in the Tab order, outside the arrow key loop.
  const choices = () => [...list.querySelectorAll<HTMLButtonElement>(
    "button:enabled:not(.switch-shut)",
  )];
  const focus = (item?: HTMLElement) => {
    item?.focus({ preventScroll: true });
    item?.scrollIntoView({ block: "nearest" });
  };
  const reveal = (last = false) => {
    cancel();
    setState("open");
    requestAnimationFrame(() => {
      if (!root.isConnected || state() !== "open") return;
      const items = choices();
      focus(last ? items.at(-1) : items.find((item) => item.hasAttribute("aria-current")) ?? items[0]);
    });
  };
  const key = (event: KeyboardEvent) => {
    if (event.altKey || event.metaKey || event.ctrlKey || event.isComposing) return;
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.target === toggle) return reveal(event.key === "ArrowUp" || event.key === "End");
    const all = choices();
    const index = all.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "Home") focus(all[0]);
    if (event.key === "End") focus(all.at(-1));
    if (event.key === "ArrowDown") focus(all[(index + 1) % all.length]);
    if (event.key === "ArrowUp") focus(all.at(index <= 0 ? -1 : index - 1));
  };
  createEffect(() => state() === "open", (open) => open ? menuLayer(dismiss) : undefined);
  createEffect(() => !!state(), (shown) => {
    if (!shown) return;
    const place = () => {
      const box = toggle.getBoundingClientRect();
      const bounds = root.getBoundingClientRect();
      const width = list.offsetWidth;
      const x = Math.max(8, Math.min(innerWidth - width - 8, box.left));
      const below = innerHeight - box.bottom - 12;
      const above = box.top - 12;
      const up = below < 250 && above > below;
      list.style.left = x - bounds.left + "px";
      list.style.setProperty("--room", Math.max(64, up ? above : below) + "px");
      list.classList.toggle("above", up);
    };
    const outside = (event: Event) => {
      if (!root.contains(event.target as Node)) setState(null);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      dismiss();
    };
    const resize = new ResizeObserver(place);
    resize.observe(root);
    place();
    list.querySelector("[aria-current]")?.scrollIntoView({ block: "nearest" });
    window.addEventListener("resize", place);
    window.addEventListener("pointerdown", outside, true);
    window.addEventListener("focusin", outside);
    window.addEventListener("keydown", escape, true);
    return () => {
      resize.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("focusin", outside);
      window.removeEventListener("keydown", escape, true);
    };
  });
  return (
    <div class="switcher" ref={root} onKeyDown={key}
      onPointerEnter={(event) => {
        cancel();
        if (!state() && event.pointerType === "mouse" && matchMedia("(hover: hover)").matches) {
          timer = window.setTimeout(() => setState("peek"), 160);
        }
      }}
      onPointerLeave={() => {
        cancel();
        if (state() === "peek") timer = window.setTimeout(dismiss, 210);
      }}>
      <button type="button" class="switch-trigger" ref={toggle} aria-label={props.label} title={props.title}
        aria-expanded={state() ? "true" : "false"}
        onClick={(event) => state() === "open" ? dismiss() : event.detail ? (cancel(), setState("open")) : reveal()}>
        {props.trigger}
        <Icon name="down" />
      </button>
      <Show when={state()}>
        <div class="switch-list" ref={list} role="group" aria-label={props.label}
          onFocusIn={() => setState("open")}>
          {props.children(dismiss)}
        </div>
      </Show>
    </div>
  );
}
