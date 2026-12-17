// File entries point to a reply. Selection is independent of the gallery,
// the files on disk and this device's pinned pictures.
import { createEffect, createMemo, createSignal, For, onSettled, Show, untrack } from "solid-js";

import { slotKey, type FileSlot } from "../lib/changes";
import { clockTime, compactBytes } from "../lib/format";
import { baseName } from "../lib/paths";
import type { FileSelection } from "../proto";
import { menuLayer } from "../state/back";
import { fileOf } from "../state/files";
import { sessionOf } from "../state/hub";
import { pinnedPictures, showPicture, temporaryPins } from "../state/pictures";
import { filesFrom } from "../state/runs";
import { related } from "../state/related";
import { changeFiles, content, DaemonError, reachable, restoreFileList, synchronized } from "../state/sessions";
import { panelOver, seek, showPanel, view, viewTogether, type Picture } from "../state/ui";
import { t } from "../strings";
import { DiagramCard } from "./DiagramCard";
import { FileIcon } from "./fileicon";
import { BusyDots, Icon } from "./ui";
import { previewVisibility } from "./visibility";

function useSelection(id: string) {
  const current = () => content.views[id]?.hiddenFiles;
  const editable = () => !!current() && !sessionOf(id)?.archived;
  const available = () => editable() && reachable(id) && synchronized(id);
  const [pending, setPending] = createSignal<{ selection: FileSelection; restore: boolean }>();
  const [undo, remember] = createSignal<FileSelection>();
  const [problem, report] = createSignal("");
  onSettled(() => { void restoreFileList(id); });

  // Deduplicate before filtering. Removing a later mention must not
  // uncover an older thumbnail, and sharing it again should bring it back.
  const earlier = related(id, "files");
  const shared = createMemo(() => filesFrom(id, false, earlier.items()));
  const hidden = createMemo(() => {
    const saved = current();
    const entries = saved?.slots;
    const keys = new Set(untrack(() => entries?.map(slotKey)));
    const change = pending();
    if (change && change.selection.revision === saved?.revision) {
      for (const key of change.selection.slots.map(slotKey)) {
        if (change.restore) keys.delete(key);
        else keys.add(key);
      }
    }
    return keys;
  });
  const visible = (entry: { slot: FileSlot }) => !hidden().has(slotKey(entry.slot));
  const files = createMemo(() => shared().files.filter(visible));
  const drawings = createMemo(() => shared().drawings.filter(visible));
  const slots = createMemo(() => [...files(), ...drawings()].map((entry) => entry.slot));
  // A second client can tidy other entries during selection. Keep only
  // the exact mentions still on screen, never a newer use of the path.
  type Choice = { keys: Set<string>; changed?: boolean };
  const [choice, choose] = createSignal<Choice | undefined>((prior) => {
    if (!editable()) return;
    const entries = slots();
    if (!available() || !prior?.keys.size) return prior;
    const keys = new Set(entries.map(slotKey).filter((key) => prior.keys.has(key)));
    return keys.size === prior.keys.size ? prior : { keys, changed: true };
  });
  const active = () => !!choice();
  const cancel = () => choose(undefined);
  createEffect(active, (editing) => {
    if (!editing) return;
    const back = menuLayer(cancel);
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.stopPropagation();
      event.preventDefault();
      cancel();
    };
    window.addEventListener("keydown", escape, true);
    return () => { back(); window.removeEventListener("keydown", escape, true); };
  });
  const selected = (slot?: FileSlot) => slot ? choice()?.keys.has(slotKey(slot)) : undefined;
  const pressed = (slot?: FileSlot) => active() ? selected(slot) ? "true" : "false" : undefined;
  const picked = createMemo(() => active() ? slots().filter(selected) : []);
  const toggle = (slot: FileSlot) => {
    const key = slotKey(slot);
    const keys = new Set(choice()?.keys);
    if (!keys.delete(key)) keys.add(key);
    choose({ keys });
  };
  const all = () => active() && picked().length === slots().length;
  const select = (everything = false) => {
    report("");
    choose({ keys: new Set(everything ? slots().map(slotKey) : []) });
  };
  const apply = async (restore: boolean) => {
    const revision = current()?.revision;
    const selection = restore ? undo() : revision !== undefined ? { revision, slots: picked() } : undefined;
    if (!available() || pending() || !selection?.slots.length || revision !== selection.revision) return;
    setPending({ selection, restore });
    cancel();
    report("");
    try {
      const revision = await changeFiles(id, selection, restore);
      remember(restore ? undefined : { revision, slots: selection.slots });
    } catch (error) {
      report(error instanceof DaemonError ? t.panel.fileListChanged : t.panel.fileListFailed);
    } finally {
      setPending(undefined);
    }
  };
  const last = () => available() && !pending() && undo()?.revision === current()?.revision ? undo() : undefined;
  return { files, drawings, active, cancel, available, select, selected, pressed, toggle, all, apply, picked, pending, last,
    problem: () => choice()?.changed ? t.panel.fileListChanged : problem(),
    earlier, originals: () => shared().originals, count: () => slots().length };
}

export function SharedFiles(props: { sessionId: string }) {
  const id = untrack(() => props.sessionId);
  const list = useSelection(id);
  const pins = createMemo(() => pinnedPictures(id));
  const [saved, setSaved] = createSignal(false);
  createEffect(() => pins().length, (count) => { if (!count) setSaved(false); });
  const filtered = () => saved() && pins().length > 0;
  const pictures = createMemo(() => list.files().filter((file) => file.image));
  const images = (): (Picture & { slot?: FileSlot })[] => filtered() ? pins() : pictures();
  const documents = createMemo(() => filtered() ? [] : list.files().filter((file) => !file.image));
  const empty = () => !list.count() && !pins().length;
  const originals = () => !filtered() && !list.active() ? list.originals() : [];
  const group = createMemo(() => {
    const n = list.picked().length;
    if (n < 2 || n > 4) return;
    const files = list.files().filter((file) => list.selected(file.slot));
    if (files.length === n) return files;
  });
  return <>
    <Show when={temporaryPins()}><p class="hint problem" role="status">{t.zoom.temporary}</p></Show>
    <div class="file-bar">
      <Show when={list.active()} fallback={
        <Show when={!empty()}>
          <div class="picture-filter">
            <Show when={pins().length} fallback={<span>{t.panel.fileCount(list.count())}</span>}>
              <button type="button" aria-pressed={filtered() ? "false" : "true"} onClick={() => setSaved(false)}>{t.zoom.all}</button>
              <button type="button" aria-pressed={filtered() ? "true" : "false"} onClick={() => setSaved(true)}>
                {t.zoom.pinned} · {pins().length}
              </button>
            </Show>
            <span class="grow" />
            <Show when={!filtered() && list.count() && !sessionOf(id)?.archived}>
              <button type="button" disabled={!list.available() || !!list.pending()} onClick={() => list.select()}>
                {t.panel.choose}
              </button>
            </Show>
          </div>
        </Show>
      }>
        <div class="picture-filter">
          <button type="button" onClick={() => list.select(!list.all())}>
            {list.all() ? t.panel.chooseNone : t.panel.chooseAll}
          </button>
          <span class="grow" />
          <Show when={group()}>{(files) =>
            <button type="button" onClick={() => { viewTogether(id, files()); list.cancel(); }}>{t.viewer.together}</button>
          }</Show>
          <button type="button" onClick={list.cancel}>{t.common.cancel}</button>
          <button type="button" class="remove-files" disabled={!list.available() || !list.picked().length}
            onClick={() => list.apply(false)}>
            <Icon name="minus" />{t.panel.remove(list.picked().length)}
          </button>
        </div>
        <p class="file-tip">{t.panel.removeHint}</p>
      </Show>
      <Show when={list.pending()}><div class="file-tip" role="status"><BusyDots /></div></Show>
      <Show when={!list.active() && list.last()}>{(last) =>
        <div class="file-tip" role="status">
          {t.panel.removed(last().slots.length)}
          <button type="button" onClick={() => list.apply(true)}>{t.panel.undo}</button>
        </div>
      }</Show>
      <Show when={list.problem()}><p role="alert" class="file-tip problem">{list.problem()}</p></Show>
    </div>
    <Show when={list.earlier.pending()}><p class="hint" role="status"><BusyDots />{t.chat.loading}</p></Show>
    <Show when={list.earlier.failed() || list.earlier.more()}>
      <button type="button" class="thread-earlier" onClick={list.earlier.retry}>
        {list.earlier.failed() ? t.attach.retry : t.chat.moreRecords}
      </button>
    </Show>
    <Show when={empty() && !originals().length && !list.earlier.pending() &&
        !list.earlier.failed() && !list.earlier.more()}>
      <p class="hint">{t.panel.noFiles}</p>
    </Show>
    <Show when={!empty()}>
      <div class="shared">
        <For each={images()} keyed={(file) => file.path}>
          {(file) => {
            const preview = previewVisibility();
            const url = () => {
              if (!preview.visible()) return null;
              const current = fileOf(id, file().path);
              return current.status === "ready" ? current.file.url : null;
            };
            return (
              <button ref={preview.ref} type="button" class="thumb" title={file().path}
                aria-pressed={list.pressed(file().slot)}
                onClick={() => list.active() ? list.toggle(file().slot!) : showPicture(id, file(), images())}>
                <Show when={url()} fallback={<span class="muted">{baseName(file().path)}</span>}>
                  {(source) => <img src={source()} alt={file().label} />}
                </Show>
              </button>
            );
          }}
        </For>
      </div>
      <Show when={!filtered() && list.drawings().length}>
        <h3 class="panel-title">{t.zoom.diagram}</h3>
        <For each={list.drawings()} keyed={(entry) => entry.id}>
          {(entry) => <DiagramCard sessionId={id} figure={entry()} selected={list.selected(entry().slot)}
            onSelect={() => list.toggle(entry().slot)} />}
        </For>
      </Show>
      <ul class="rows shared-documents">
        <For each={documents()} keyed={(file) => file.path}>
          {(file) => {
            const name = () => file().name ?? baseName(file().path);
            return <li>
              <button type="button" class="row-line" title={file().path} aria-pressed={list.pressed(file().slot)}
                onClick={() => list.active() ? list.toggle(file().slot) :
                  view({ kind: "file", sessionId: id, path: file().path, name: file().name })}>
                <FileIcon path={name()} />
                <span class="row-name">{file().label || name()}</span>
                <Show when={file().label && file().label !== name()}>
                  <span class="muted row-note">{name()}</span>
                </Show>
              </button>
            </li>;
          }}
        </For>
      </ul>
    </Show>
    <Show when={originals().length}>
      <h3 class="panel-title">{t.panel.largeReplies}</h3>
      <ul class="rows shared-documents">
        <For each={originals()} keyed={(entry) => entry.id}>{(entry) =>
          <li>
            <button type="button" class="row-line" onClick={() => {
              if (panelOver()) showPanel(null);
              seek(id, entry().id);
            }}>
              <Icon name="context" />
              <span class="row-name">{clockTime(entry().at)} · {compactBytes(entry().size)}</span>
              <span class="muted row-note">{t.item.readOriginal}</span>
            </button>
          </li>
        }</For>
      </ul>
    </Show>
  </>;
}
