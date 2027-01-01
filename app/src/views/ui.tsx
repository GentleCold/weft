// Building blocks every screen shares.

import { writeText } from "../lib/clipboard";
import { createEffect, createSignal, For, onCleanup, onSettled, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { captureDrag } from "../lib/drag";
import { menuLayer } from "../state/back";

import { pieces } from "../lib/find";
import type { Cli, SessionState } from "../proto";
import { t } from "../strings";

import { FINISH, ICONS, type Glyph, type IconName } from "../lib/icons";
export type { IconName };

export function Drawing(props: { shape: Glyph; class?: string }): JSX.Element {
  return (
    <svg class={props.class} viewBox="0 0 20 20" aria-hidden="true">
      <path class={props.shape.solid ? "strand" : undefined} d={props.shape.line} />
      <path class="band" d={props.shape.band} />
    </svg>
  );
}

export function Icon(props: { name: IconName }): JSX.Element {
  return <Drawing class={`icon icon-${props.name}`} shape={ICONS[props.name]} />;
}

/** Leave the subtree mounted only for its exit transition. */
export function Disclosure(props: { open: boolean; children: JSX.Element }): JSX.Element {
  const [mounted, mount] = createSignal(false);
  createEffect(() => props.open, (open, was) => {
    if (open || !was || !matchMedia("(prefers-reduced-motion: no-preference)").matches) {
      mount(open);
      return;
    }
    const timer = window.setTimeout(() => mount(false), 160);
    return () => clearTimeout(timer);
  });
  return <Show when={props.open || mounted()}>
    <div class="disclosure" inert={!props.open}><div>{props.children}</div></div>
  </Show>;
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
  kind?: "primary" | "secondary" | "plain" | "danger";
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
  caption?: string;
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
      <Show when={props.caption}><span>{props.caption}</span></Show>
    </button>
  );
}

export function CopyMessage(props: { text: () => string; label?: string; compact?: boolean; write?: () => Promise<void> }): JSX.Element {
  const [copied, setCopied] = createSignal(false);
  const [manual, setManual] = createSignal(false);
  let timer: number | undefined;
  onCleanup(() => window.clearTimeout(timer));
  const copy = async () => {
    try {
      if (props.write) await props.write();
      else await writeText(props.text());
      setManual(false);
      setCopied(true);
      window.clearTimeout(timer);
      timer = window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
      setManual(true);
    }
  };
  const label = () => copied() ? t.join.copied : props.label ?? t.item.copy;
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
  icon?: IconName;
  danger?: boolean;
  disabled?: boolean;
  onSelect: () => void;
}

/** The open list of a menu, hung from `within`: a press outside of that or
 *  Escape shuts it, and so does choosing. */
export function MenuList(props: {
  items: MenuItem[]; within: () => HTMLElement; caption?: string; onDismiss?: () => void; onClose: () => void;
}): JSX.Element {
  let list!: HTMLUListElement;
  const choices = () => Array.from(list.querySelectorAll<HTMLButtonElement>("button:enabled"));
  const dismiss = () => {
    props.onDismiss?.();
    props.within().querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')?.focus({ preventScroll: true });
    props.onClose();
  };
  onSettled(() => {
    const root = props.within();
    // Directory rows can live in a one-row scroll area. Their menu uses a portal.
    const directory = root.closest(".row")?.closest(".directory");
    const parent = (directory ?? root.closest(".side-list, .chat, .dialog-body"))?.getBoundingClientRect();
    const { top, bottom, right } = root.getBoundingClientRect();
    const below = (parent?.bottom ?? innerHeight) - bottom;
    const above = top - (parent?.top ?? 0);
    const up = below < list.offsetHeight + 8 && above > below;
    if (up) list.classList.add("above");
    if (directory) {
      list.classList.add("directory-menu");
      list.style.right = Math.max(8, Math.min(innerWidth - right + 8, innerWidth - list.offsetWidth - 8)) + "px";
      if (up) list.style.bottom = innerHeight - top + 4 + "px";
      else list.style.top = bottom + 4 + "px";
      directory.addEventListener("scroll", props.onClose, true);
      window.addEventListener("resize", props.onClose);
    }
    list.style.maxHeight = Math.max(56, Math.max(above, below) - 10) + "px";
    choices()[0]?.focus({ preventScroll: true });
    const remove = menuLayer(dismiss);
    const outside = (event: Event) => {
      const target = event.target as Node;
      if (!root.contains(target) && !list.contains(target)) props.onClose();
    };
    window.addEventListener("pointerdown", outside);
    window.addEventListener("focusin", outside);
    return () => {
      remove();
      directory?.removeEventListener("scroll", props.onClose, true);
      window.removeEventListener("resize", props.onClose);
      window.removeEventListener("pointerdown", outside);
      window.removeEventListener("focusin", outside);
    };
  });
  const key = (event: KeyboardEvent) => {
    const all = choices();
    const at = all.indexOf(document.activeElement as HTMLButtonElement);
    switch (event.key) {
      case "Home": all[0]?.focus(); break;
      case "End": all.at(-1)?.focus(); break;
      case "ArrowDown": all[(at + 1) % all.length]?.focus(); break;
      case "ArrowUp": all.at(at - 1)?.focus(); break;
      case "Escape": dismiss(); break;
      default: return;
    }
    event.preventDefault();
    event.stopPropagation();
  };
  return (
    <ul class="menu-list" role="menu" ref={list} onKeyDown={key}>
      <Show when={props.caption}>{(caption) => <li role="presentation">{caption()}</li>}</Show>
      <For each={props.items}>
        {(item) => (
          <li>
            <button
              type="button"
              role="menuitem"
              class={{ danger: !!item.danger }}
              disabled={item.disabled}
              onClick={() => {
                dismiss();
                item.onSelect();
              }}
            >
              <Show when={item.icon}>{(name) => <Icon name={name()} />}</Show>
              {item.label}
            </button>
          </li>
        )}
      </For>
    </ul>
  );
}

/** What else can be done with something, behind one button. */
export function Menu(props: { icon?: IconName; caption?: string; label: string; items: MenuItem[] }): JSX.Element {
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
        onKeyDown={event => {
          if (event.key !== "Escape" || !open() || event.isComposing) return;
          event.preventDefault();
          event.stopPropagation();
          setOpen(false);
        }}
        onClick={() => setOpen((was) => !was)}
      >
        <Icon name={props.icon ?? "more"} />
        <Show when={props.caption}><span>{props.caption}</span></Show>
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
  label: string;
  value: T;
  options: { value: T; label: string }[];
  onChange: (value: T) => void;
  disabled?: boolean;
}): JSX.Element {
  let group!: HTMLDivElement;
  const move = (event: KeyboardEvent, at: number) => {
    if (props.disabled || event.defaultPrevented || event.isComposing ||
        event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const last = props.options.length - 1;
    let next: number;
    switch (event.key) {
      case "ArrowLeft": case "ArrowUp": next = at ? at - 1 : last; break;
      case "ArrowRight": case "ArrowDown": next = at === last ? 0 : at + 1; break;
      case "Home": next = 0; break;
      case "End": next = last; break;
      default: return;
    }
    event.preventDefault();
    group.querySelectorAll("button")[next].focus();
    if (next !== at) props.onChange(props.options[next].value);
  };
  return (
    <div class="segmented" role="radiogroup" aria-label={props.label} ref={group}>
      <For each={props.options} keyed={(option) => option.value}>
        {(option, at) => {
          const selected = () => props.value === option().value;
          return (
            <button type="button" role="radio" aria-label={option().label} aria-checked={selected() ? "true" : "false"}
              tabindex={selected() ? 0 : -1} class={{ on: selected() }} disabled={props.disabled}
              onKeyDown={(event) => move(event, at())} onClick={() => props.onChange(option().value)}>
              {option().label}
            </button>
          );
        }}
      </For>
    </div>
  );
}

/** A line between two parts of the window, dragged to move it. `edge` says
 *  where the line is, in px from the window's left; `onMove` where it is
 *  wanted, and whether it was let go there; a double click is `onReset`. */
export function DragLine(props: {
  style?: JSX.CSSProperties;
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
      style={props.style}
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
      onDblClick={() => props.onReset()}
    />
  );
}

/** A modal panel. Escape and a click outside close it. */
export function Dialog(props: {
  title: string;
  onClose: () => void;
  children: JSX.Element;
  back?: () => void;
  /** For a short question: stays a small box on a phone too. */
  compact?: boolean;
}): JSX.Element {
  const opener = document.activeElement;
  let scrim!: HTMLDivElement;
  let dialog!: HTMLElement;
  let closing = false;
  const dismiss = () => {
    if (closing) return;
    if (props.back) return props.back();
    if (!matchMedia("(prefers-reduced-motion: no-preference)").matches) return props.onClose();
    closing = true;
    // Keep the backdrop until the last frame so a second click cannot pass through.
    dialog.inert = true;
    const fade = scrim.animate({ opacity: 0 }, { duration: 110, easing: "ease-in" });
    fade.oncancel = fade.onfinish = () => {
      if (!scrim.isConnected) return;
      closing = false;
      dialog.inert = false;
      props.onClose();
    };
  };
  onSettled(() => {
    const top = () => scrim === [...document.querySelectorAll(".scrim")].at(-1);
    if (top() && !scrim.contains(document.activeElement)) dialog.focus({ preventScroll: true });
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.defaultPrevented || !["Tab", "Escape"].includes(event.key) || !top()) return;
      if (event.key === "Escape") return dismiss();
      const targets = [...scrim.querySelectorAll<HTMLElement>(
        'button, input, textarea, a[href], details > summary, [tabindex], [contenteditable="true"]',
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
    <div class="scrim" ref={scrim} onClick={(event) => event.target === event.currentTarget && dismiss()}>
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
          <IconButton icon="close" label={t.common.close} onClick={dismiss} />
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

/** The shuttle passes behind the centre warp and over the outer two. */
export function ThreadLoader() {
  return (
    <svg class="thread-loader" viewBox="0 0 32 20" aria-hidden="true" stroke-linecap="round">
      <path d="M10 4 7 16M25 4l-3 12" />
      <path class="shuttle" d="M8 10Q10 7 16 7T24 10Q22 13 16 13T8 10Z" />
      <path d="M18 2 14 18" />
    </svg>
  );
}

// Draw the last stitch only on a live transition, never when returning to history.
export function ThreadFinish(props: { complete: boolean }) {
  const arrived = !untrack(() => props.complete);
  return (
    <Show when={props.complete}>
      <svg class={{ "thread-finish": true, arrived }} viewBox="0 0 20 20" role="img" aria-label={t.chat.completed}>
        {FINISH.map(line => <path d={line} pathLength="1" />)}
      </svg>
    </Show>
  );
}

type Activity = { state: SessionState; unread?: boolean; manual?: boolean; background?: boolean };

export function activityLabel(row: Activity) {
  const background = row.background && row.state === "idle";
  if (row.unread && row.state === "idle" && !background) return row.manual ? t.side.unread : t.side.finished;
  const text = background ? t.item.activity.background : t.state[row.state];
  return row.unread ? text + " · " + t.side.unread : text;
}

export function StateMark(props: Activity): JSX.Element {
  const state = () => props.background && props.state === "idle" ? "running" : props.state;
  return (
    <Show when={state() !== "idle" || props.unread}>
      <span class={{ "session-mark": true, unread: !!props.unread }}
        data-state={state()} role="img" aria-label={activityLabel(props)} title={activityLabel(props)}>
        <Show when={state() === "running"}><ThreadLoader /></Show>
        <Show when={state() === "idle" && props.manual}><Icon name="unread" /></Show>
        <ThreadFinish complete={state() === "idle" && !props.manual} />
        <Show when={state() === "needs_input" || state() === "error"}>
          <Drawing class="session-notice" shape={props.state === "needs_input" ? ICONS.question : ICONS.warning} />
        </Show>
      </span>
    </Show>
  );
}

export function CliChip(props: { cli: Cli }): JSX.Element {
  return (
    <span class="chip" data-cli={props.cli}>
      {t.cli[props.cli]}
    </span>
  );
}
