import { createEffect, For, onSettled, Show } from "solid-js";

import { clockTime } from "../lib/format";
import { createLoad } from "../lib/load";
import { menuLayer } from "../state/back";
import { label, references } from "../state/references";
import { sessionOf, targetOf } from "../state/hub";
import { editStash, reachable } from "../state/sessions";
import { flushStashes, STASH_LIMIT, tray, type TrayEntry } from "../state/stashSync";
import { deleteStash } from "../state/stashes";
import { confirm } from "../state/ui";
import { t } from "../strings";
import { BusyDots, Icon, IconButton } from "./ui";

function preview(id: string, stash: TrayEntry) {
  let text = stash.text.slice(0, 300);
  text = text.replace(/ · \d{13}】/g, "】");
  for (const ref of references(text)) text = text.replaceAll(ref.marker, () => label(id, ref));
  return text;
}

export function Stashes(props: {
  id: string;
  trigger: HTMLButtonElement;
  hasDraft: boolean;
  disabled: boolean;
  pending: boolean;
  apply: (stash: TrayEntry) => void;
  close: () => void;
  failed: () => void;
}) {
  const rows = createLoad((_, signal) => tray(props.id, signal));
  let panel!: HTMLElement;
  const close = () => {
    props.close();
    props.trigger.focus({ preventScroll: true });
  };
  const online = () => reachable(props.id);
  createEffect(online, (ready) => {
    rows.reload();
    if (!ready) return;
    let current = true;
    void flushStashes(props.id).then((changed) => {
      if (current && changed) rows.reload();
    }).catch(props.failed);
    return () => { current = false; };
  });
  onSettled(() => {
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
  const privateCopy = (entry: TrayEntry) => !!entry.local && !entry.local.sync;
  const unavailable = (entry: TrayEntry) => props.pending || props.disabled || (!online() && !privateCopy(entry));
  const remove = async (entry: TrayEntry) => {
    const id = props.id;
    const run = sessionOf(id)?.run_id;
    if (!run) return;
    props.close();
    if (!await confirm(privateCopy(entry) ? t.chat.deleteLocalStash : t.chat.deleteStashHint, t.chat.deleteStash)) return;
    try {
      if (privateCopy(entry)) return await deleteStash(entry.local!);
      if (!entry.owner || targetOf(id)?.machineId !== entry.owner) throw new Error("machine changed");
      await editStash(id, run, entry.key, { kind: "delete" });
      if (entry.local) await deleteStash(entry.local).catch(() => {});
    } catch {
      props.failed();
    }
  };
  return <section class="stashes" tabindex={-1} ref={panel} aria-label={t.chat.stashes}>
    <header>
      <strong>{t.chat.stashes}</strong>
      <span class="grow" />
      <IconButton icon="close" label={t.common.close} onClick={close} />
    </header>
    <Show when={props.hasDraft && rows.data()?.length}><p>{t.chat.stashFirst}</p></Show>
    <Show when={rows.busy() || props.pending}><BusyDots /></Show>
    <Show when={rows.problem()}><p class="problem" role="alert">{t.chat.stashFailed}</p></Show>
    <Show when={!online()}><p>{t.chat.stashOffline}</p></Show>
    <Show when={(rows.data()?.filter((entry) => !privateCopy(entry)).length ?? 0) > STASH_LIMIT}><p>{t.chat.stashFull}</p></Show>
    <Show when={online() && rows.data()?.length === 0}><p>{t.chat.noStashes}</p></Show>
    <For each={rows.data()} keyed={(entry) => entry.key}>
      {(entry) => <div class="stash-row">
        <button type="button" disabled={props.hasDraft || unavailable(entry())}
          onClick={() => props.apply(entry())} title={t.chat.restoreStash}>
          <time>{clockTime(entry().at)}</time>
          <span>{preview(props.id, entry())}</span>
          <Show when={entry().local}><small>{privateCopy(entry()) ? t.chat.localStash : t.chat.stashPending}</small></Show>
          <Show when={entry().files}><small><Icon name="clip" />{entry().files}</small></Show>
          <Icon name="edit" />
        </button>
        <IconButton icon="trash" label={t.chat.deleteStash} disabled={unavailable(entry())}
          onClick={() => remove(entry())} />
      </div>}
    </For>
  </section>;
}
