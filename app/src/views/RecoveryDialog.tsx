import { createSignal, For, Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import { messageCopy, withdraw } from "../state/outbox";
import { missingDrafts, missingMessages, recoveryCount, sessionOf } from "../state/hub";
import { discardCopy, savedCopies } from "../state/edits";
import { content, discardLocalDraft, recoverEdit } from "../state/sessions";
import { confirm, select } from "../state/ui";
import { t } from "../strings";
import { Button, CopyMessage, Dialog } from "./ui";

export function RecoveryDialog(props: { onClose: () => void }): JSX.Element {
  const [problem, setProblem] = createSignal("");
  return (
    <Dialog title={t.recovery.title} onClose={props.onClose}>
      <Show when={problem()}><p class="problem" role="alert">{problem()}</p></Show>
      <Show when={savedCopies().length}><p class="hint">{t.recovery.otherDrafts}</p></Show>
      <For each={savedCopies()}>{({ edit, key }) => {
        const text = () => messageCopy({ text: edit.text, attachments: edit.files });
        const restore = () => {
          if (!recoverEdit(key)) return setProblem(t.recovery.draftBusy);
          if (sessionOf(edit.id)) {
            select(edit.id);
            props.onClose();
          }
        };
        const remove = async () => {
          if (await confirm(t.recovery.discardDraft, t.recovery.discard)) {
            await discardCopy(key).catch(() => setProblem(t.chat.draftStorage));
          }
        };
        return <article class="draft-entry">
          <strong>{sessionOf(edit.id)?.title || t.side.untitled}</strong>
          <pre class="command">{text() || t.recovery.emptyDraft}</pre>
          <div>
            <Button disabled={!!sessionOf(edit.id)?.archived} onClick={restore}>{t.recovery.restore}</Button>
            <Show when={text()}><CopyMessage text={text} /></Show>
            <Button kind="danger" onClick={remove}>{t.recovery.discard}</Button>
          </div>
        </article>;
      }}</For>
      <Show when={missingMessages().length + missingDrafts().length}><p class="hint">{t.recovery.missing}</p></Show>
      <For each={missingDrafts()} keyed={(session) => session.id}>{(session) => {
        const view = () => content.views[session().id];
        const text = () => messageCopy({ text: view()?.draft ?? "", attachments: view()?.draftFiles ?? [] });
        const remove = async () => {
          const { id } = session();
          if (await confirm(t.recovery.discardDraft, t.recovery.discard) && missingDrafts().some((s) => s.id === id)) {
            discardLocalDraft(id);
          }
        };
        return <article class="draft-entry">
          <strong>{session().title || t.side.untitled}</strong>
          <pre class="command">{text() || t.recovery.emptyDraft}</pre>
          <div>
            <Show when={text()}><CopyMessage text={text} /></Show>
            <Button kind="danger" onClick={remove}>{t.recovery.discard}</Button>
          </div>
        </article>;
      }}</For>
      <For each={missingMessages()} keyed={(entry) => entry.key}>
        {(entry) => {
          const text = () => messageCopy(entry());
          const action = () => entry().posted ? t.chat.dismissSent : t.chat.unqueue;
          const remove = async () => {
            const { key, posted } = entry();
            if (await confirm(posted ? t.chat.dismissConfirm : t.recovery.withdraw, action())) withdraw(key, posted);
          };
          return <article class="draft-entry">
            <pre class="command">{text()}</pre>
            <Show when={entry().withdrawalFailed}><span class="problem">{t.chat.withdrawFailed}</span></Show>
            <div>
              <CopyMessage text={text} />
              <Button kind="danger" onClick={remove}>{action()}</Button>
            </div>
          </article>;
        }}
      </For>
      <Show when={!recoveryCount()}><p class="hint">{t.recovery.empty}</p></Show>
    </Dialog>
  );
}
