// Choosing from a list that opens at a field: a select, and a field to type
// in that suggests what could be typed.

import { createEffect, createMemo, createSignal, For, onSettled, Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import { Icon, type IconName } from "./ui";

/** One thing to choose. `note` says more about it, in small type. */
export interface Choice<T extends string = string> {
  value: T;
  label: string;
  note?: string;
  icon?: IconName;
}

/** Where the list goes: under `anchor` and as wide, or above it when there
 *  is more room there. */
function place(anchor: HTMLElement): Record<string, string> {
  const box = anchor.getBoundingClientRect();
  const below = window.innerHeight - box.bottom - 12;
  const above = box.top - 12;
  const up = below < 180 && above > below;
  return {
    left: `${box.left}px`,
    width: `${box.width}px`,
    "max-height": `${Math.max(80, Math.min(288, up ? above : below))}px`,
    // Above, the list's shadow falls toward the anchor: it gets room.
    ...(up ? { bottom: `${window.innerHeight - box.top + 8}px` } : { top: `${box.bottom + 4}px` }),
  };
}

/** The open list. It lies over everything, so nothing it stands in cuts it
 *  off, and follows `anchor` when the window or what holds the anchor moves.
 *  `active` is the choice the keyboard is at; `current` the one in force. */
export function Choices<T extends string>(props: {
  anchor: HTMLElement;
  choices: Choice<T>[];
  active: number;
  current?: T;
  mono?: boolean;
  onPick: (choice: Choice<T>) => void;
}): JSX.Element {
  const [where, setWhere] = createSignal(place(props.anchor));
  let list!: HTMLUListElement;
  onSettled(() => {
    const move = (event?: Event) => event?.target !== list && setWhere(place(props.anchor));
    window.addEventListener("resize", move);
    window.addEventListener("scroll", move, true);
    return () => {
      window.removeEventListener("resize", move);
      window.removeEventListener("scroll", move, true);
    };
  });
  // The choice the keyboard is at stays in view.
  createEffect(
    () => props.active,
    (at) => {
      const row = list.children[at] as HTMLElement | undefined;
      if (!row) return;
      if (row.offsetTop < list.scrollTop) list.scrollTop = row.offsetTop;
      else if (row.offsetTop + row.offsetHeight > list.scrollTop + list.clientHeight)
        list.scrollTop = row.offsetTop + row.offsetHeight - list.clientHeight;
    },
  );
  return (
    <ul class={{ choices: true, mono: !!props.mono }} role="listbox" ref={list} style={where()}>
      <For each={props.choices}>
        {(choice, at) => (
          <li
            role="option"
            aria-selected={choice.value === props.current ? "true" : "false"}
            class={{ active: at() === props.active, current: choice.value === props.current }}
            // The field keeps the keyboard while a choice is clicked.
            onPointerDown={(event) => event.preventDefault()}
            onClick={(event) => {
              // Inside a label a click would go on to the field and open it again.
              event.preventDefault();
              props.onPick(choice);
            }}
          >
            <Show when={choice.icon}>{(name) => <Icon name={name()} />}</Show>
            <span class="choice-label">{choice.label}</span>
            <Show when={choice.note}>
              <span class="choice-note">{choice.note}</span>
            </Show>
            <Show when={choice.value === props.current}>
              <Icon name="check" />
            </Show>
          </li>
        )}
      </For>
    </ul>
  );
}

/** Shuts `shut` on a press anywhere outside `root`, while `open`. */
function shutOutside(open: () => boolean, root: () => HTMLElement, shut: () => void): void {
  createEffect(open, (shown) => {
    if (!shown) return;
    const onPointer = (event: PointerEvent) => !root().contains(event.target as Node) && shut();
    window.addEventListener("pointerdown", onPointer, true);
    return () => window.removeEventListener("pointerdown", onPointer, true);
  });
}

/** One of a list, shown as the field's text; a press opens the list. The
 *  arrow keys move in it, Enter takes, Escape leaves it. `small` is the form
 *  that stands in a line of other things. */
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
}): JSX.Element {
  const [open, setOpen] = createSignal(false);
  const [active, setActive] = createSignal(0);
  let root!: HTMLSpanElement;
  let field!: HTMLButtonElement;
  const current = () => props.options.find((option) => option.value === props.value);
  const show = () => {
    setActive(Math.max(0, props.options.findIndex((option) => option.value === props.value)));
    setOpen(true);
  };
  const pick = (choice: Choice<T>) => {
    setOpen(false);
    if (choice.value !== props.value) props.onChange(choice.value);
  };
  shutOutside(open, () => root, () => setOpen(false));
  const onKeyDown = (event: KeyboardEvent) => {
    const { key } = event;
    if (!open()) {
      if (key !== "ArrowDown" && key !== "ArrowUp") return;
      event.preventDefault();
      return show();
    }
    if (key === "Escape") {
      // The dialog the field stands in stays.
      event.stopPropagation();
      setOpen(false);
    } else if (key === "ArrowDown" || key === "ArrowUp") {
      const step = key === "ArrowDown" ? 1 : -1;
      setActive((at) => Math.min(Math.max(at + step, 0), props.options.length - 1));
    } else if (key === "Enter" || key === " ") {
      const choice = props.options[active()];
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
        <span class={{ "choice-label": true, unset: !current() }}>{current()?.label ?? props.placeholder ?? ""}</span>
        <Icon name="down" />
      </button>
      <Show when={open()}>
        <Choices
          anchor={props.small ? root : field}
          choices={props.options}
          active={active()}
          current={props.value}
          mono={props.mono}
          onPick={pick}
        />
      </Show>
    </span>
  );
}

/** A field to type in that lists what could be typed. With `filter`, the
 *  list holds the choices that contain what is typed; without, all of them:
 *  whoever gives them has matched them already. The arrow keys move in the
 *  list, Enter and Tab take the choice they are at, Escape shuts the list. */
export function Combo(props: {
  value: string;
  choices: Choice[];
  onInput: (value: string) => void;
  filter?: boolean;
  mono?: boolean;
  required?: boolean;
  placeholder?: string;
}): JSX.Element {
  const [focused, setFocused] = createSignal(false);
  // Shut by hand until the text changes again.
  const [shut, setShut] = createSignal(false);
  const [active, setActive] = createSignal(-1);
  let field!: HTMLInputElement;
  const matches = createMemo(() => {
    if (props.filter === false) return props.choices;
    const typed = props.value.trim().toLowerCase();
    const found = props.choices.filter((choice) => choice.value.toLowerCase().includes(typed));
    // Nothing to suggest once the text is the one choice left.
    return found.length === 1 && found[0].value === props.value ? [] : found;
  });
  const open = () => focused() && !shut() && matches().length > 0;
  const type = (value: string) => {
    setShut(false);
    setActive(-1);
    props.onInput(value);
  };
  const pick = (choice: Choice) => {
    setShut(true);
    setActive(-1);
    props.onInput(choice.value);
  };
  const onKeyDown = (event: KeyboardEvent) => {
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
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onKeyDown={onKeyDown}
      />
      <Show when={open()}>
        <Choices anchor={field} choices={matches()} active={active()} mono={props.mono} onPick={pick} />
      </Show>
    </span>
  );
}
