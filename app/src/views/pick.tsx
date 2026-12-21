// Choosing from a list that opens at a field: a select, and a field to type
// in that suggests what could be typed.

import { createEffect, createMemo, createSignal, createUniqueId, For, onSettled, Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import { touch } from "../lib/device";
import { menuLayer } from "../state/back";
import { Icon, type IconName } from "./ui";

/** One thing to choose. `note` says more about it, in small type; `brief`
 *  is what the field shows of it once chosen, where the label is too long. */
export interface Choice<T extends string = string> {
  value: T;
  label: string;
  brief?: string;
  group?: string;
  note?: string;
  icon?: IconName;
}

/** A field above the list to narrow it by. */
export interface Find {
  text: string;
  placeholder: string;
  onInput: (text: string) => void;
  onKeyDown: (event: KeyboardEvent) => void;
}

/** Where the list goes: under `anchor` and as wide, or above it when there
 *  is more room there. A list wider than its anchor grows toward the middle
 *  of the window, so it stays on screen. */
function place(anchor: HTMLElement, width?: number): Record<string, string> {
  const box = anchor.getBoundingClientRect();
  const viewport = window.visualViewport;
  const top = viewport?.offsetTop ?? 0;
  const below = top + (viewport?.height ?? window.innerHeight) - box.bottom - 12;
  const above = box.top - top - 12;
  const up = below < 180 && above > below;
  const start = viewport?.offsetLeft ?? 0;
  const space = viewport?.width ?? window.innerWidth;
  const size = width ?? box.width;
  const ideal = box.left + box.width / 2 > start + space / 2 ? box.right - size : box.left;
  const left = Math.max(start + 6, Math.min(ideal, start + space - size - 8));
  return {
    left: left + "px",
    width: `${box.width}px`,
    // Under a finger the rows are taller: seven and a half of them, the half saying that there are more.
    "max-height": `${Math.max(80, Math.min(touch ? 324 : 288, up ? above : below))}px`,
    // Above, the list's shadow falls toward the anchor: it gets room.
    ...(up ? { bottom: `${window.innerHeight - box.top + 8}px` } : { top: `${box.bottom + 4}px` }),
    // Whatever narrows the list stays next to the anchor.
    "flex-direction": up ? "column-reverse" : "column",
    "transform-origin": up ? "bottom" : "top",
  };
}

/** The open list. It lies over everything, so nothing it stands in cuts it
 *  off, and follows `anchor` when the window or what holds the anchor moves.
 *  `active` is the choice the keyboard is at; `current` the one in force.
 *  With `find`, a field to narrow the list by stands next to the anchor and
 *  takes the keyboard. */
export function Choices<T extends string>(props: {
  anchor: HTMLElement;
  input?: HTMLElement;
  label?: string;
  choices: Choice<T>[];
  completions?: boolean;
  caption?: string;
  active: number;
  current?: T;
  mono?: boolean;
  find?: Find;
  onPick: (choice: Choice<T>) => void;
}): JSX.Element {
  const [where, setWhere] = createSignal(place(props.anchor));
  const listId = createUniqueId();
  let list!: HTMLUListElement;
  let finder: HTMLInputElement | undefined;
  onSettled(() => {
    // A contained or transformed pane would otherwise offset fixed children.
    // Keep the DOM ancestry for focus, label and outside-click handling.
    const popup = list.parentElement!;
    if (!props.completions && popup.isConnected) popup.showPopover?.();
    const input = finder ?? props.input;
    input?.setAttribute("aria-controls", listId);
    // On a touch screen the keyboard stays down until the field is tapped.
    if (!touch) finder?.focus();
    let frame = 0;
    const move = (event?: Event) => {
      if (event?.target === list || frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        setWhere(place(props.anchor, popup.offsetWidth));
      });
    };
    const resize = new ResizeObserver(() => move());
    resize.observe(props.anchor);
    resize.observe(popup);
    move();
    window.visualViewport?.addEventListener("resize", move);
    window.visualViewport?.addEventListener("scroll", move);
    window.addEventListener("resize", move);
    window.addEventListener("scroll", move, true);
    return () => {
      input?.removeAttribute("aria-activedescendant");
      input?.removeAttribute("aria-controls");
      cancelAnimationFrame(frame);
      resize.disconnect();
      window.visualViewport?.removeEventListener("resize", move);
      window.visualViewport?.removeEventListener("scroll", move);
      window.removeEventListener("resize", move);
      window.removeEventListener("scroll", move, true);
    };
  });
  // The choice the keyboard is at stays in view.
  createEffect(
    () => [props.active, props.choices[props.active]?.value] as const,
    ([at]) => {
      const row = list.querySelectorAll<HTMLElement>('[role="option"]')[at];
      const input = finder ?? props.input;
      if (row) input?.setAttribute("aria-activedescendant", row.id);
      else input?.removeAttribute("aria-activedescendant");
      if (!row) return;
      if (row.offsetTop < list.scrollTop) list.scrollTop = row.offsetTop;
      else if (row.offsetTop + row.offsetHeight > list.scrollTop + list.clientHeight)
        list.scrollTop = row.offsetTop + row.offsetHeight - list.clientHeight;
    },
  );
  return (
    <div popover={props.completions ? undefined : "manual"}
      class={{ choices: true, completions: !!props.completions, mono: !!props.mono }} style={where()}>
      <Show when={props.find}>
        {(find) => (
          <input
            class="choices-find"
            ref={finder}
            value={find().text}
            placeholder={find().placeholder}
            autocapitalize="off"
            spellcheck={false}
            onInput={(event) => find().onInput(event.currentTarget.value)}
            onKeyDown={(event) => find().onKeyDown(event)}
          />
        )}
      </Show>
      <Show when={props.caption}><span class="choice-caption">{props.caption}</span></Show>
      <ul role="listbox" id={listId} aria-label={props.label} ref={list}>
        <For each={props.choices} keyed={(item) => item.value}>
          {(choice, at) => (<>
            <Show when={choice().group && props.choices[at() - 1]?.group !== choice().group}>
              <li role="presentation" class="choice-group">{choice().group}</li>
            </Show>
            <li
              id={listId + "-" + at()}
              role="option"
              title={choice().note}
              aria-selected={(props.current === undefined ? at() === props.active : choice().value === props.current)
                ? "true" : "false"}
              class={{ active: at() === props.active, current: choice().value === props.current,
                described: !!choice().group && !!choice().note }}
              // Keep mouse focus on the field. Cancelling touch pointerdown
              // suppresses the subsequent click in WebKit.
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => {
                // Inside a label a click would go on to the field and open it again.
                event.preventDefault();
                props.onPick(choice());
              }}
            >
              <Show when={choice().icon}>{(name) => <Icon name={name()} />}</Show>
              <span class="choice-label">{choice().label}</span>
              <Show when={choice().note}>
                <span class="choice-note">{choice().note}</span>
              </Show>
              <Show when={choice().value === props.current}>
                <Icon name="check" />
              </Show>
            </li>
          </>)}
        </For>
      </ul>
    </div>
  );
}

/** Shuts `shut` on a press anywhere outside `root`, while `open`. */
function shutOutside(open: () => boolean, root: () => HTMLElement, shut: () => void): void {
  createEffect(open, (shown) => {
    if (!shown) return;
    const outside = (event: Event) => !root().contains(event.target as Node) && shut();
    window.addEventListener("pointerdown", outside, true);
    window.addEventListener("focusin", outside, true);
    const remove = menuLayer(shut);
    return () => {
      remove();
      window.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("focusin", outside, true);
    };
  });
}

/** One of a list, shown as the field's text; a press opens the list. The
 *  arrow keys move in it, Enter takes, Escape leaves it. `small` is the form
 *  that stands in a line of other things. `find` puts a field over a long
 *  list to narrow it by; `lead` is a word before the field's text that says
 *  what is chosen here. */
export function Select<T extends string>(props: {
  value: T;
  options: Choice<T>[];
  onChange: (value: T) => void;
  disabled?: boolean;
  small?: boolean;
  label?: string;
  /** What the field shows when the value is none of the options. */
  placeholder?: string;
  mono?: boolean;
  find?: string;
  custom?: (value: string) => Choice<T> | undefined;
  onOpen?: () => void;
  lead?: JSX.Element;
}): JSX.Element {
  const [open, setOpen] = createSignal(false);
  const [active, setActive] = createSignal(0);
  const [sought, setSought] = createSignal("");
  let root!: HTMLSpanElement;
  let field!: HTMLButtonElement;
  const current = () => props.options.find((option) => option.value === props.value);
  const listed = createMemo(() => {
    const words = sought().trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length === 0) return props.options;
    const matches = props.options.filter((option) => {
      const title = (option.label + " " + (option.note ?? "")).toLowerCase();
      return words.every((word) => title.includes(word));
    });
    const value = sought().trim();
    if (!props.custom) return matches;
    const exact = matches.find((option) => option.value === value);
    const first = exact ?? props.custom(value);
    return first ? [first, ...matches.filter((option) => option !== exact)] : matches;
  });
  const show = () => {
    // WebKit leaves clicked buttons unfocused. Keep arrows and Escape on the select.
    field.focus({ preventScroll: true });
    props.onOpen?.();
    setSought("");
    setActive(Math.max(0, props.options.findIndex((option) => option.value === props.value)));
    setOpen(true);
  };
  const shut = () => {
    setOpen(false);
    // The keyboard was in the field that narrows the list.
    if (props.find) field.focus();
  };
  const pick = (choice: Choice<T>) => {
    shut();
    if (choice.value !== props.value) props.onChange(choice.value);
  };
  const seek = (text: string) => {
    setSought(text);
    setActive(0);
  };
  shutOutside(open, () => root, () => setOpen(false));
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.isComposing || event.keyCode === 229) return;
    const { key } = event;
    if (!open()) {
      if (key !== "ArrowDown" && key !== "ArrowUp") return;
      event.preventDefault();
      return show();
    }
    if (key === "Escape") {
      // The dialog the field stands in stays.
      event.stopPropagation();
      shut();
    } else if (key === "ArrowDown" || key === "ArrowUp") {
      const step = key === "ArrowDown" ? 1 : -1;
      setActive((at) => Math.min(Math.max(at + step, 0), listed().length - 1));
    } else if (key === "Enter" || (key === " " && !props.find)) {
      const choice = listed()[active()];
      if (choice) pick(choice);
    } else if (key === "Tab") return setOpen(false);
    else return;
    event.preventDefault();
  };
  return (
    <span class={{ select: true, small: !!props.small, open: open() }} ref={root}>
      <button
        type="button"
        ref={field}
        class={{ "select-field": true, mono: !!props.mono }}
        aria-haspopup="listbox"
        aria-expanded={open() ? "true" : "false"}
        aria-label={props.label}
        title={props.label}
        disabled={props.disabled}
        onClick={() => (open() ? setOpen(false) : show())}
        onKeyDown={onKeyDown}
      >
        <Show when={current()?.icon}>{(name) => <Icon name={name()} />}</Show>
        <Show when={props.lead}>
          <span class="select-lead">{props.lead}</span>
        </Show>
        <span class={{ "choice-label": true, unset: !current() }}>
          {current()?.brief ?? current()?.label ?? props.placeholder ?? ""}
        </span>
        <Icon name="down" />
      </button>
      <Show when={open()}>
        <Choices
          anchor={props.small ? root : field}
          label={props.label}
          choices={listed()}
          active={active()}
          current={props.value}
          mono={props.mono}
          find={
            props.find ? { text: sought(), placeholder: props.find, onInput: seek, onKeyDown } : undefined
          }
          onPick={pick}
        />
      </Show>
    </span>
  );
}

/** A field to type in that lists what could be typed. With `filter`, the
 *  list holds the choices that contain what is typed; without, all of them:
 *  whoever gives them has matched them already. A field just entered lists
 *  every choice, whatever it holds. The arrow keys move in the list, Enter
 *  and Tab take the choice they are at, Escape shuts the list. */
export function Combo(props: {
  disabled?: boolean;
  value: string;
  choices: Choice[];
  onInput: (value: string) => void;
  filter?: boolean;
  /** A choice leads to more choices, as a directory does: the list stays
   *  open once one is taken. */
  descend?: boolean;
  mono?: boolean;
  required?: boolean;
  placeholder?: string;
}): JSX.Element {
  const [focused, setFocused] = createSignal(false);
  // Shut by hand until the text changes again.
  const [shut, setShut] = createSignal(false);
  const [active, setActive] = createSignal(-1);
  // Until its text is changed, the field offers every choice: one is picked
  // more often than typed.
  const [edited, setEdited] = createSignal(false);
  let field!: HTMLInputElement;
  const matches = createMemo(() => {
    if (props.filter === false || !edited()) return props.choices;
    const typed = props.value.trim().toLowerCase();
    const found = props.choices.filter((choice) => choice.value.toLowerCase().includes(typed));
    // Nothing to suggest once the text is the one choice left.
    return found.length === 1 && found[0].value === props.value ? [] : found;
  });
  const open = () => focused() && !shut() && matches().length > 0;
  createEffect(open, (shown) => shown ? menuLayer(() => setShut(true)) : undefined);
  const type = (value: string) => {
    setShut(false);
    setEdited(true);
    setActive(-1);
    props.onInput(value);
  };
  const pick = (choice: Choice) => {
    setShut(!props.descend);
    setActive(-1);
    props.onInput(choice.value);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.isComposing || event.keyCode === 229) return;
    const { key } = event;
    if (!open()) {
      if (key === "ArrowDown" && matches().length > 0) {
        setShut(false);
        event.preventDefault();
      }
      return;
    }
    if (key === "Escape") {
      event.stopPropagation();
      setShut(true);
    } else if (key === "ArrowDown" || key === "ArrowUp") {
      const step = key === "ArrowDown" ? 1 : -1;
      setActive((at) => (at + step + matches().length + (at < 0 && step < 0 ? 1 : 0)) % matches().length);
    } else if (key === "Enter" || key === "Tab") {
      // Tab completes to the first choice where the list is already matched
      // to the text; elsewhere both keys take only what the arrows chose.
      const at = active() < 0 && key === "Tab" && props.filter === false ? 0 : active();
      const choice = matches()[at];
      if (!choice || choice.value === props.value) return;
      pick(choice);
    } else return;
    event.preventDefault();
  };
  return (
    <span class="combo">
      <input
        ref={field}
        disabled={props.disabled}
        class={{ mono: !!props.mono }}
        value={props.value}
        placeholder={props.placeholder}
        required={props.required}
        role="combobox"
        aria-expanded={open() ? "true" : "false"}
        autocomplete="off"
        autocapitalize="off"
        spellcheck={false}
        onInput={(event) => type(event.currentTarget.value)}
        onFocus={() => {
          setEdited(false);
          setFocused(true);
        }}
        onBlur={() => setFocused(false)}
        onKeyDown={onKeyDown}
      />
      <Show when={open()}>
        <Choices
          anchor={field}
          input={field}
          choices={matches()}
          active={active()}
          current={props.value}
          mono={props.mono}
          onPick={pick}
        />
      </Show>
    </span>
  );
}
