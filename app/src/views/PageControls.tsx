import { Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import { t } from "../strings";
import { IconButton } from "./ui";

export function PageControls(props: {
  page: number; count: number; step: (page: number) => void; continuous?: boolean;
}): JSX.Element {
  let submitted = false;
  return <>
    <Show when={!props.continuous}>
      <IconButton icon="back" label={t.viewer.previous} disabled={!props.page}
        onClick={() => props.step(props.page - 1)} />
    </Show>
    <input aria-label={t.viewer.page} type="text" inputmode="numeric" enterkeyhint="go" value={String(props.page + 1)}
      onFocus={(e) => e.currentTarget.select()}
      onKeyDown={(e) => {
        if (e.isComposing || e.keyCode === 229 || (e.key !== "Enter" && e.key !== "Escape")) return;
        e.preventDefault();
        if (e.key === "Escape") e.currentTarget.value = String(props.page + 1);
        submitted = e.key === "Enter";
        e.currentTarget.blur();
        submitted = false;
      }}
      onBlur={(e) => {
        const input = e.currentTarget.value.trim();
        const next = /^\d+$/.test(input) ? Number(input) - 1 : -1;
        e.currentTarget.value = String(props.page + 1);
        // In a continuous PDF, entering the current page returns to its top.
        if (next >= 0 && next < props.count && (next !== props.page || submitted && props.continuous)) props.step(next);
      }} />
    <span>/ {props.count}</span>
    <Show when={!props.continuous}>
      <IconButton icon="chevron" label={t.viewer.next} disabled={props.page + 1 >= props.count}
        onClick={() => props.step(props.page + 1)} />
    </Show>
  </>;
}
