// Building blocks every screen shares.

import { createSignal, For, onCleanup, onSettled, Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import { captureDrag } from "../lib/drag";

import { pieces } from "../lib/find";
import type { Cli, SessionState } from "../proto";
import { t } from "../strings";

export const ICONS = {
  plus: "M3.5 10H16.5M10 3.5V7M10 13V16.5",
  up: "M4 9L10 3 16 9M10 4V16.5",
  home: "M2 9.5 10 3 18 9.5M4.5 9.5V17H8V12H12V17H15.5V9.5",
  context: "M2.5 6 10 2.5 17.5 6 10 9.5ZM3 10.5 10 14 17 10.5M3 14.5 10 18 17 14.5",
  history: "M2.5 4.5V9H7M3 8a7 7 0 1 1 .8 6M10 6.5V10L13 12",
  minus: "M3.5 10H16.5",
  sliders: "M2 6H5M13 6H18M8 4H11V8H8ZM2 14H8M16 14H18M11 12H14V16H11Z",
  send: "M3 9 10 2 17 9M10 3V13M10 16V17",
  stop: "M4.5 4.5H15.5V15.5H4.5Z",
  back: "M13 3.5 6.5 10 13 16.5",
  down: "M3.5 7 10 13.5 16.5 7",
  chevron: "M7 3.5 13.5 10 7 16.5",
  edit: "M3 17 4 12 13.5 2.5 17.5 6.5 8 16ZM11 5 15 9M12 17H17",
  grip: "M6 4H7M13 4H14M6 10H7M13 10H14M6 16H7M13 16H14",
  trash: "M2.5 5.5H17.5M8 2.5H12M5 8 6 17H14L15 8M10 9V13",
  close: "M4.5 4.5 15.5 15.5M15.5 4.5 4.5 15.5",
  check: "M3 10 8 15 17 5",
  refresh: "M17 4V9H12M17 8A7 7 0 0 0 4 6M3 16V11H8M3 12A7 7 0 0 0 16 14",
  terminal: "M2 3.5H18V16.5H2ZM5.5 7.5 8.5 10 5.5 12.5M11 12.5H14.5",
  paste: "M5 5H3.5V17.5H16.5V5H15M7.5 2.5H12.5V6H7.5ZM7 10H13M7 13.5H10",
  columns: "M2 3H18V17H2ZM10 3V17M5 7H7M13 7H15",
  rows: "M2 3H18V17H2ZM2 10H18M5 6.5H8M5 13.5H8",
  file: "M4 2.5H11L16 7.5V17.5H4ZM11 3V8H16M7.5 13H12.5",
  download: "M10 2V12M5 8 10 13 15 8M3 14V17H17V14",
  sidebar: "M2 3H18V17H2ZM8 3V17M5 7V8M5 11V12",
  layout: "M2 3H18V17H2ZM10 3V17M10 10H18",
  panel: "M2 3H18V17H2ZM12 3V17M15 7V8M15 11V12",
  bolt: "M11 2 4 11H9L8 18 16 8H11Z",
  branch: "M5.5 6V14M14.5 6V7Q14.5 10 10 10T5.5 13M4 3H7V6H4ZM13 3H16V6H13ZM4 14H7V17H4Z",
  fork: "M10 17V12L4.5 7V3M10 12 15.5 7V3M3 3H6M14 3H17",
  rewind: "M7 3 2.5 7.5 7 12M3 7.5H13A4.5 4.5 0 1 1 13 16.5H9",
  more: "M3 10H4M9.5 10H10.5M16 10H17",
  copy: "M7.5 7.5H17V17H7.5ZM3 12.5V3H12.5",
  folder: "M2 4H8L10 6H18V16.5H2ZM2 9H9",
  pin: "M6 3H14M7 3V8L3.5 12H16.5L13 8V3M10 12V17.5",
  archive: "M2.5 3H17.5V7H2.5ZM4 8V17H16V8M8 11H12",
  search: "M14 8.5A5.5 5.5 0 1 1 3 8.5 5.5 5.5 0 1 1 14 8.5ZM13 13 17.5 17.5",
  clip: "M7 10 13 4A3 3 0 0 1 17 8L9 16A4.25 4.25 0 0 1 3 10L10 3M13.5 7.5 8 13",
  globe: "M18 10A8 8 0 1 1 2 10 8 8 0 1 1 18 10ZM2 10H18M10 2Q3 10 10 18Q17 10 10 2",
  shuttle: "M2 10 8 5H12L18 10 12 15H8ZM8 10H12",
} as const;

export type IconName = keyof typeof ICONS;

export function Icon(props: { name: IconName }): JSX.Element {
  return (
    <svg class="icon" viewBox="0 0 20 20" aria-hidden="true">
      <path d={ICONS[props.name]} />
    </svg>
  );
}

export function Weave(): JSX.Element {
  return <span class="weave" aria-hidden="true" />;
}

export function BusyDots(): JSX.Element {
  return <span class="busy-dots" aria-hidden="true"><i /><i /><i /></span>;
}

export function Button(props: {
  children: JSX.Element;
  onClick?: () => void;
  kind?: "primary" | "plain" | "danger";
  type?: "button" | "submit";
  disabled?: boolean;
  title?: string;
}): JSX.Element {
  return (
    <button
      type={props.type ?? "button"}
      class={`btn btn-${props.kind ?? "plain"}`}
      disabled={props.disabled}
      title={props.title}
      onClick={() => props.onClick?.()}
    >
      {props.children}
    </button>
  );
}

/** A square button that shows only an icon; `label` names it. `mark` puts
 *  a dot on it and says what the dot means. */
export function IconButton(props: {
  icon: IconName;
  label: string;
  mark?: string;
  disabled?: boolean;
  /** Whether what the button shows is on screen now. */
  on?: boolean;
  onClick: () => void;
}): JSX.Element {
  const label = () => (props.mark ? `${props.label} · ${props.mark}` : props.label);
  return (
    <button
      type="button"
      class={{ "icon-btn": true, marked: !!props.mark, on: !!props.on }}
      title={label()}
      aria-label={label()}
      disabled={props.disabled}
      aria-pressed={props.on === undefined ? undefined : props.on ? "true" : "false"}
      onClick={() => props.onClick()}
    >
      <Icon name={props.icon} />
    </button>
  );
}

export function CopyMessage(props: { text: () => string; compact?: boolean; write?: () => Promise<void> }): JSX.Element {
  const [copied, setCopied] = createSignal(false);
  const [manual, setManual] = createSignal(false);
  let timer: number | undefined;
  onCleanup(() => window.clearTimeout(timer));
  const copy = async () => {
    try {
      if (props.write) await props.write();
      else await navigator.clipboard.writeText(props.text());
      setManual(false);
      setCopied(true);
      window.clearTimeout(timer);
      timer = window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
      setManual(true);
    }
  };
  const label = () => copied() ? t.join.copied : t.item.copy;
  return (
    <>
      <Show when={props.compact} fallback={<Button onClick={copy}>{label()}</Button>}>
        <IconButton icon={copied() ? "check" : "copy"} label={label()} onClick={copy} />
      </Show>
      <Show when={manual()}>
        <label class="manual-copy">{t.chat.manualCopy}
          <textarea readonly value={props.text()} onFocus={(event) => event.currentTarget.select()} />
        </label>
      </Show>
    </>
  );
}

/** One thing a menu offers. */
export interface MenuItem {
  label: string;
  danger?: boolean;
  disabled?: boolean;
  onSelect: () => void;
}

/** The open list of a menu, hung from `within`: a press outside of that or
 *  Escape shuts it, and so does choosing. */
export function MenuList(props: { items: MenuItem[]; within: () => HTMLElement; onClose: () => void }): JSX.Element {
  onSettled(() => {
    const onPointer = (event: PointerEvent) => !props.within().contains(event.target as Node) && props.onClose();
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && props.onClose();
    window.addEventListener("pointerdown", onPointer);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onPointer);
      window.removeEventListener("keydown", onKey);
    };
  });
  return (
    <ul class="menu-list" role="menu">
      <For each={props.items}>
        {(item) => (
          <li>
            <button
              type="button"
              role="menuitem"
              class={{ danger: !!item.danger }}
              disabled={item.disabled}
              onClick={() => {
                props.onClose();
                item.onSelect();
              }}
            >
              {item.label}
            </button>
          </li>
        )}
      </For>
    </ul>
  );
}

/** What else can be done with something, behind one button. */
export function Menu(props: { icon?: IconName; label: string; items: MenuItem[] }): JSX.Element {
  const [open, setOpen] = createSignal(false);
  let root!: HTMLSpanElement;
  return (
    <span class="menu" ref={root}>
      <button
        type="button"
        class={{ "icon-btn": true, on: open() }}
        title={props.label}
        aria-label={props.label}
        aria-haspopup="menu"
        aria-expanded={open() ? "true" : "false"}
        onClick={() => setOpen((was) => !was)}
      >
        <Icon name={props.icon ?? "more"} />
      </button>
      <Show when={open()}>
        <MenuList items={props.items} within={() => root} onClose={() => setOpen(false)} />
      </Show>
    </span>
  );
}

/** A labelled form control with an optional hint under it. */
export function Field(props: { label: string; hint?: string; children: JSX.Element }): JSX.Element {
  return (
    <label class="field">
      <span class="field-label">{props.label}</span>
      {props.children}
      <Show when={props.hint}>
        <span class="field-hint">{props.hint}</span>
      </Show>
    </label>
  );
}

/** One choice out of a few, shown side by side. */
export function Segmented<T extends string>(props: {
  value: T;
  options: { value: T; label: string }[];
  onChange: (value: T) => void;
  disabled?: boolean;
}): JSX.Element {
  return (
    <div class="segmented" role="radiogroup">
      <For each={props.options}>
        {(option) => (
          <button
            type="button"
            role="radio"
            aria-label={option.label}
            aria-checked={props.value === option.value ? "true" : "false"}
            class={{ on: props.value === option.value }}
            disabled={props.disabled}
            onClick={() => props.onChange(option.value)}
          >
            {option.label}
          </button>
        )}
      </For>
    </div>
  );
}

/** A line between two parts of the window, dragged to move it. `edge` says
 *  where the line is, in px from the window's left; `onMove` where it is
 *  wanted, and whether it was let go there; a double click is `onReset`. */
export function DragLine(props: {
  class?: string;
  title: string;
  horizontal?: boolean;
  edge: (line: HTMLElement) => number;
  onMove: (line: HTMLElement, x: number, keep: boolean) => void;
  onReset: () => void;
}): JSX.Element {
  let line!: HTMLDivElement;
  // How far from the line it was taken hold of.
  const position = (event: PointerEvent) => props.horizontal ? event.clientY : event.clientX;
  let grip = 0;
  let last: number | undefined;
  const finish = () => {
    if (last !== undefined && line.isConnected) props.onMove(line, last, true);
    last = undefined;
    setDragging(false);
  };
  const [dragging, setDragging] = createSignal(false);
  const move = (event: PointerEvent, keep: boolean) => {
    if (!line.hasPointerCapture(event.pointerId)) return;
    last = position(event) - grip;
    if (keep) finish();
    else props.onMove(line, last, false);
  };
  return (
    <div
      ref={line}
      class={["pane-line", props.class, { dragging: dragging(), horizontal: props.horizontal }]}
      role="separator"
      tabindex={0}
      aria-label={props.title}
      aria-orientation={props.horizontal ? "horizontal" : "vertical"}
      onKeyDown={(event) => {
        const keys = props.horizontal ? ["ArrowUp", "ArrowDown"] : ["ArrowLeft", "ArrowRight"];
        if (event.key === "Enter") return props.onReset();
        const at = keys.indexOf(event.key);
        if (at < 0) return;
        event.preventDefault();
        props.onMove(line, props.edge(line) + (at ? 24 : -24), true);
      }}
      title={props.title}
      onPointerDown={(event) => {
        if (!captureDrag(line, event, finish)) return;
        grip = position(event) - props.edge(line);
        setDragging(true);
      }}
      onPointerMove={(event) => move(event, false)}
      onPointerUp={(event) => move(event, true)}
      onLostPointerCapture={finish}
      onDblClick={props.onReset}
    />
  );
}

/** A modal panel. Escape and a click outside close it. */
export function Dialog(props: {
  title: string;
  onClose: () => void;
  children: JSX.Element;
  /** For a short question: stays a small box on a phone too. */
  compact?: boolean;
}): JSX.Element {
  const opener = document.activeElement;
  let scrim!: HTMLDivElement;
  let dialog!: HTMLElement;
  onSettled(() => {
    const top = () => scrim === [...document.querySelectorAll(".scrim")].at(-1);
    if (top() && !scrim.contains(document.activeElement)) dialog.focus({ preventScroll: true });
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !["Tab", "Escape"].includes(event.key) || !top()) return;
      if (event.key === "Escape") return props.onClose();
      const targets = [...scrim.querySelectorAll<HTMLElement>(
        'button, input, textarea, a[href], [tabindex], [contenteditable="true"]',
      )].filter((node) => node.tabIndex >= 0 && !node.matches(":disabled") && node.getClientRects().length);
      const first = targets[0];
      const last = targets.at(-1);
      const active = document.activeElement;
      if (!targets.some((node) => node === active) || active === (event.shiftKey ? first : last)) {
        event.preventDefault();
        (event.shiftKey ? last : first)?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      if (opener instanceof HTMLElement && opener.isConnected &&
          (document.activeElement === document.body || scrim.contains(document.activeElement))) {
        opener.focus({ preventScroll: true });
      }
    };
  });
  return (
    <div class="scrim" ref={scrim} onClick={(event) => event.target === event.currentTarget && props.onClose()}>
      <section
        class={{ dialog: true, compact: !!props.compact }}
        ref={dialog}
        tabindex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={props.title}
      >
        <header class="dialog-head">
          <h2>{props.title}</h2>
          <IconButton icon="close" label={t.common.close} onClick={props.onClose} />
        </header>
        <div class="dialog-body">{props.children}</div>
      </section>
    </div>
  );
}

/** Asks before something that cannot be undone. `action` names the deed
 *  and is the button that does it. */
export function Confirm(props: { text: string; action: string; onSettle: (yes: boolean) => void }): JSX.Element {
  return (
    <Dialog title={props.action} onClose={() => props.onSettle(false)} compact>
      <p>{props.text}</p>
      <footer class="form-foot">
        <span class="grow" />
        <Button onClick={() => props.onSettle(false)}>{t.common.cancel}</Button>
        <Button kind="danger" onClick={() => props.onSettle(true)}>
          {props.action}
        </Button>
      </footer>
    </Dialog>
  );
}

/** A QR code from its rows: one string per row, `1` for a dark module. */
export function QrCode(props: { rows: string[]; label: string }): JSX.Element {
  const dark = () =>
    props.rows
      .map((row, y) => [...row].map((module, x) => (module === "1" ? `M${x} ${y}h1v1h-1z` : "")).join(""))
      .join("");
  // Four modules of white around the code, as a reader expects.
  const side = () => props.rows.length + 8;
  return (
    <svg
      class="qr"
      viewBox={`-4 -4 ${side()} ${side()}`}
      shape-rendering="crispEdges"
      role="img"
      aria-label={props.label}
    >
      <path d={dark()} />
    </svg>
  );
}

/** A text with every place `needle` stands in it marked. */
export function Marked(props: { text: string; needle: string }): JSX.Element {
  return (
    <For each={pieces(props.text, props.needle)}>
      {(piece) => (piece.hit ? <mark>{piece.text}</mark> : <>{piece.text}</>)}
    </For>
  );
}

export function StateMark(props: { state: SessionState; unread?: boolean }): JSX.Element {
  return (
    <span
      class={{ "state-mark": true, unread: !!props.unread && props.state === "idle" }}
      data-state={props.state}
      title={t.state[props.state]}
    />
  );
}

export function CliChip(props: { cli: Cli }): JSX.Element {
  return (
    <span class="chip" data-cli={props.cli}>
      {t.cli[props.cli]}
    </span>
  );
}
