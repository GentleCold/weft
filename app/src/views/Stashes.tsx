import { For, onSettled, Show } from "solid-js";

import { clockTime } from "../lib/format";
import { createLoad } from "../lib/load";
import { menuLayer } from "../state/back";
import { label, references } from "../state/references";
import { deleteStash, listStashes, type Stash } from "../state/stashes";
import { confirm } from "../state/ui";
import { t } from "../strings";
import { BusyDots, Icon, IconButton } from "./ui";

function preview(id: string, stash: Stash) {
  let text = stash.text.slice(0, 300);
  for (const { name, marker } of stash.parts) text = text.replaceAll(marker, () => "【" + name + "】");
  for (const ref of references(text)) text = text.replaceAll(ref.marker, () => label(id, ref));
  return text;
}

export function Stashes(props: {
  id: string;
  trigger: HTMLButtonElement;
  hasDraft: boolean;
  disabled: boolean;
  pending: boolean;
  apply: (stash?: Stash) => void;
  close: () => void;
  failed: () => void;
}) {
  const rows = createLoad(() => listStashes(props.id));
  let panel!: HTMLElement;
  const close = () => {
    props.close();
    props.trigger.focus({ preventScroll: true });
  };
  onSettled(() => {
    rows.reload();
    const back = menuLayer(close);
    const outside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!panel.contains(target) && !props.trigger.contains(target)) props.close();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      close();
    };
    window.addEventListener("pointerdown", outside, true);
    window.addEventListener("keydown", escape, true);
    panel.focus({ preventScroll: true });
    return () => {
      back();
      window.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("keydown", escape, true);
    };
  });
  const remove = async (entry: Stash) => {
    props.close();
    if (!await confirm(t.chat.deleteStashHint, t.chat.deleteStash)) return;
    try {
      await deleteStash(entry);
    } catch {
      props.failed();
    }
  };
  return <section class="stashes" tabindex={-1} ref={panel} aria-label={t.chat.stashes}>
    <header>
      <strong>{t.chat.stashes}</strong>
      <span class="grow" />
      <Show when={props.hasDraft}>
        <button type="button" disabled={props.pending || props.disabled} onClick={() => props.apply()}>
          <Icon name="stash" />{t.chat.stashDraft}
        </button>
      </Show>
      <IconButton icon="close" label={t.common.close} onClick={close} />
    </header>
    <Show when={props.hasDraft && rows.data()?.length}><p>{t.chat.stashFirst}</p></Show>
    <Show when={rows.busy() || props.pending}><BusyDots /></Show>
    <Show when={rows.problem()}><p class="problem" role="alert">{t.chat.stashFailed}</p></Show>
    <Show when={rows.data()?.length === 0}><p>{t.chat.noStashes}</p></Show>
    <For each={rows.data()} keyed={(entry) => entry.key}>
      {(entry) => <div class="stash-row">
        <button type="button" disabled={props.hasDraft || props.pending || props.disabled}
          onClick={() => props.apply(entry())} title={t.chat.restoreStash}>
          <time>{clockTime(entry().at)}</time>
          <span>{preview(props.id, entry())}</span>
          <Show when={entry().parts.length}><small><Icon name="clip" />{entry().parts.length}</small></Show>
          <Icon name="edit" />
        </button>
        <IconButton icon="trash" label={t.chat.deleteStash} disabled={props.pending} onClick={() => remove(entry())} />
      </div>}
    </For>
  </section>;
}
