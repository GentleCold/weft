// Building blocks every screen shares.

import { createSignal, For, onCleanup, onSettled, Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import { pieces } from "../lib/find";
import type { Cli, SessionState } from "../proto";
import { t } from "../strings";

const ICONS = {
  plus: "M10 4v12M4 10h12",
  up: "M4 10l6-6 6 6M10 4v12",
  home: "M2 10l8-7 8 7M5 8v9h10V8M9 17v-5h2v5",
  context: "M3 6l7-3 7 3-7 3zM3 10l7 3 7-3M3 14l7 3 7-3",
  history: "M3 4v5h5M3 9a7 7 0 1 1 1 5M10 6v5l3 1",
  minus: "M4 10h12",
  sliders: "M3 6h6M13 6h4M9 4v4h4V4zM3 14h4M11 14h6M7 12v4h4v-4z",
  send: "M10 16V4M4.5 9.5L10 4l5.5 5.5",
  stop: "M5 5h10v10H5z",
  back: "M12 4l-6 6 6 6",
  down: "M4 8l6 6 6-6",
  chevron: "M7 4l6 6-6 6",
  edit: "M4 16h3l9-9-3-3-9 9zM12 5l3 3",
  grip: "M6 5h2m4 0h2M6 10h2m4 0h2M6 15h2m4 0h2",
  trash: "M4 6.5h12M8 3.5h4M6 6.5l.8 10h6.4l.8-10",
  close: "M5 5l10 10M15 5L5 15",
  check: "M4 10.5l4 4 8-9",
  refresh: "M16 12a6.4 6.4 0 1 1-1.5-6.5L16 7M16 3v4h-4",
  terminal: "M2 4h16v12H2zM5 8l2 2-2 2M10 12h4",
  paste: "M6 5H4v12h12V5h-2M7 3h6v4H7zM8 11h4",
  columns: "M2 3h16v14H2zM10 3v14",
  rows: "M2 3h16v14H2zM2 10h16",
  file: "M5.5 3h5.5l4 4v10h-9.5zM11 3v4h4",
  download: "M10 3v10M5.5 8.5L10 13l4.5-4.5M4 16.5h12",
  panel: "M3 4h14v12H3zM12 4v12",
  bolt: "M11 3L5 11h4l-1 6 6-8h-4z",
  branch: "M6 6v8M14 6v2c0 3-8 1.5-8 5M5 3.5h2v2H5zM13 3.5h2v2h-2zM5 14.5h2v2H5z",
  fork: "M10 17v-6M10 11L5 7V3M10 11l5-4V3",
  rewind: "M8 16h4a4 4 0 0 0 0-8H4M7.5 4.5L4 8l3.5 3.5",
  more: "M3.5 9.5h1v1h-1zM9.5 9.5h1v1h-1zM15.5 9.5h1v1h-1z",
  copy: "M7 7h9v9H7zM4 13V4h9",
  folder: "M3 5h5l2 2h7v9H3z",
  pin: "M7.5 3h5l-.7 5 3.2 3H5l3.2-3zM10 11v6",
  archive: "M3 4h14v4H3zM4.5 8v8h11V8M8 11.5h4",
  search: "M8.5 14a5.5 5.5 0 1 1 0-11 5.5 5.5 0 0 1 0 11zM12.5 12.5L17 17",
  clip: "M9.2 6.2L5.3 10.1A3.5 3.5 0 0 0 10.3 15.1L15.9 9.4A1.75 1.75 0 0 0 13.5 6.9L8.5 11.9",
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

export function CopyMessage(props: { text: () => string; compact?: boolean }): JSX.Element {
  const [copied, setCopied] = createSignal(false);
  const [manual, setManual] = createSignal(false);
  let timer: number | undefined;
  onCleanup(() => window.clearTimeout(timer));
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(props.text());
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
export function Menu(props: { label: string; items: MenuItem[] }): JSX.Element {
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
        <Icon name="more" />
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
  const [dragging, setDragging] = createSignal(false);
  const move = (event: PointerEvent, keep: boolean) => {
    if (line.hasPointerCapture(event.pointerId)) props.onMove(line, position(event) - grip, keep);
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
        if (event.button !== 0) return;
        grip = position(event) - props.edge(line);
        line.setPointerCapture(event.pointerId);
        setDragging(true);
      }}
      onPointerMove={(event) => move(event, false)}
      onPointerUp={(event) => move(event, true)}
      onLostPointerCapture={() => setDragging(false)}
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
