import { createMemo, createSignal, onCleanup, onSettled, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { branchLabel } from "../lib/format";
import { byId } from "../lib/list";
import { briefPath } from "../lib/paths";
import type { Session } from "../proto";
import { hub, machineOf, renameSession } from "../state/hub";
import { content } from "../state/sessions";
import { selected, switchRun } from "../state/ui";
import { t } from "../strings";
import { ThreadLoader } from "./ui";

// The /rename command can reach the title in the toolbar or a split pane.
interface Rename {
  id: string;
  value: string;
  start: number;
  end: number;
}

const [editing, edit] = createSignal<Rename>();
export function renameThread(session: Session, name?: string) {
  if (session.archived) return;
  if (!name) edit({ id: session.id, value: session.title, start: 0, end: session.title.length });
  else if (name.trim() && name.trim() !== session.title) renameSession(session.id, name.trim());
}

export function ThreadTitle(props: { session: Session }): JSX.Element {
  const id = untrack(() => props.session.id);
  const title = () => props.session.title || t.side.untitled;
  const archived = () => !!props.session.archived;
  const preset = createMemo(() => byId(hub.presets, props.session.preset_id));
  const machine = createMemo(() => machineOf(preset()));
  const view = () => content.views[id];
  const progress = () => {
    const current = view();
    if (current?.rewinding) return t.chat.rewinding;
    const owner = machine();
    if (!owner?.online || !current?.syncing || !(current.loaded || current.preview?.length)) return;
    const status = content.daemons[owner.id] ?? "connecting";
    if (status === "online" || status === "connecting") return t.chat.syncing;
  };
  const finish = (name: string | null) => {
    if (untrack(editing)?.id !== id) return;
    edit(undefined);
    if (name) renameThread(props.session, name);
  };
  // A resize can transfer the same title between the toolbar and its pane.
  onCleanup(() => { if (untrack(selected) !== id) finish(null); });
  return (
    <div class="chat-title">
      <Show when={editing()?.id === id && !archived()} fallback={
        <button type="button" class="chat-name" disabled={archived()} title={title()}
          aria-label={archived() ? title() : title() + " · " + t.chat.rename} onClick={() => renameThread(props.session)}>
          <strong>{title()}</strong>
        </button>
      }>
        <TitleInput draft={editing()!} onDone={finish} />
      </Show>
      <button type="button" class="chat-meta" disabled={archived()} title={archived() ? props.session.cwd : t.session.change}
        onClick={() => switchRun(props.session)}>
        <Show when={progress()}>{(label) => (
          <span class="sync-badge" role="status" aria-label={label()}>
            <ThreadLoader />
            <span class="sync-full">{label()}</span>
            <span class="sync-short">{view()?.rewinding ? t.chat.rewindShort : t.chat.syncing}</span>
          </span>
        )}</Show>
        <span class="chat-who">
          <span class="chat-engine">{preset() && t.cli[preset()!.cli]} · </span>{machine()?.name}
        </span>
        <Show
          when={props.session.worktree}
          fallback={
            <span class="chat-dir" title={props.session.cwd}>
              {briefPath(props.session.cwd)}
            </span>
          }
        >
          {(branch) => (
            <span class="chip chip-branch" title={`${branch()} · ${props.session.cwd}`}>{branchLabel(branch())}</span>
          )}
        </Show>
      </button>
    </div>
  );
}

/** The session's title while it is being changed. Enter or leaving the
 *  field keeps the new title, Escape the old one. */
function TitleInput(props: { draft: Rename; onDone: (title: string | null) => void }): JSX.Element {
  let field!: HTMLInputElement;
  let done = false;
  const draft = untrack(() => props.draft);
  const remember = () => {
    draft.value = field.value;
    draft.start = field.selectionStart ?? field.value.length;
    draft.end = field.selectionEnd ?? draft.start;
  };
  onCleanup(() => { done = true; });
  const finish = (title: string | null) => {
    if (done) return;
    done = true;
    props.onDone(title);
  };
  onSettled(() => {
    field.focus();
    field.setSelectionRange(draft.start, draft.end);
  });
  return (
    <input
      ref={field}
      class="title-input"
      value={draft.value}
      onInput={remember}
      onSelect={remember}
      aria-label={t.chat.rename}
      onKeyDown={(event) => {
        if (event.isComposing || event.keyCode === 229) return;
        if (event.key === "Enter") {
          event.preventDefault();
          finish(event.currentTarget.value);
        }
        else if (event.key === "Escape") {
          event.preventDefault();
          finish(null);
        }
      }}
      onBlur={() => queueMicrotask(() => finish(field.value))}
    />
  );
}
