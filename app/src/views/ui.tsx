// Building blocks every screen shares.

import { For, onSettled, Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import type { Cli, SessionState } from "../proto";
import { t } from "../strings";

const ICONS = {
  plus: "M10 4v12M4 10h12",
  sliders: "M3 6h6M13 6h4M9 4v4h4V4zM3 14h4M11 14h6M7 12v4h4v-4z",
  send: "M10 16V4M4.5 9.5L10 4l5.5 5.5",
  stop: "M5 5h10v10H5z",
  back: "M12 4l-6 6 6 6",
  down: "M4 8l6 6 6-6",
  chevron: "M7 4l6 6-6 6",
  edit: "M4 16h3l9-9-3-3-9 9zM12 5l3 3",
  trash: "M4 6h12M8 6V4h4v2M6 6l1 10h6l1-10",
  close: "M5 5l10 10M15 5L5 15",
  check: "M4 10.5l4 4 8-9",
} as const;

export type IconName = keyof typeof ICONS;

export function Icon(props: { name: IconName }): JSX.Element {
  return (
    <svg class="icon" viewBox="0 0 20 20" aria-hidden="true">
      <path d={ICONS[props.name]} />
    </svg>
  );
}

/** The logo's four ribbons. `busy` makes them take turns lifting. */
export function Weave(props: { busy?: boolean }): JSX.Element {
  return (
    <span class={{ weave: true, busy: !!props.busy }} aria-hidden="true">
      <i />
      <i />
      <i />
      <i />
    </span>
  );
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

/** A square button that shows only an icon; `label` names it. */
export function IconButton(props: { icon: IconName; label: string; onClick: () => void }): JSX.Element {
  return (
    <button type="button" class="icon-btn" title={props.label} aria-label={props.label} onClick={() => props.onClick()}>
      <Icon name={props.icon} />
    </button>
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

/** A modal panel. Escape and a click outside close it. */
export function Dialog(props: { title: string; onClose: () => void; children: JSX.Element }): JSX.Element {
  onSettled(() => {
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && props.onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });
  return (
    <div class="scrim" onClick={(event) => event.target === event.currentTarget && props.onClose()}>
      <section class="dialog" role="dialog" aria-modal="true" aria-label={props.title}>
        <header class="dialog-head">
          <h2>{props.title}</h2>
          <IconButton icon="close" label={t.common.close} onClick={props.onClose} />
        </header>
        <div class="dialog-body">{props.children}</div>
      </section>
    </div>
  );
}

/** The small square that says what a session is doing. */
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
