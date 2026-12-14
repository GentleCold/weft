import { For, Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import { clockTime } from "../lib/format";
import { messageCopy, withdraw } from "../state/outbox";
import { hub, missingMessages, purge, restore, trash } from "../state/hub";
import { confirm } from "../state/ui";
import { t } from "../strings";
import { Button, Dialog } from "./ui";

export function TrashDialog(props: { onClose: () => void }): JSX.Element {
  const offline = () => hub.status !== "online";
  return (
    <Dialog title={t.trash.title} onClose={props.onClose}>
      <Show when={offline()}><p class="hint">{t.link.hubOffline}</p></Show>
      <Show when={missingMessages().length}><p class="hint">{t.trash.missing}</p></Show>
      <For each={missingMessages()} keyed={(entry) => entry.key}>
        {(entry) => {
          const text = () => messageCopy(entry());
          const remove = async () => {
            const key = entry().key;
            if (await confirm(t.trash.withdraw, t.chat.unqueue)) withdraw(key);
          };
          return <article class="trash-entry">
            <pre class="command">{text()}</pre>
            <Show when={entry().withdrawalFailed}><span class="problem">{t.chat.withdrawFailed}</span></Show>
            <div>
              <Button onClick={() => navigator.clipboard?.writeText(text()).catch(() => {})}>{t.item.copy}</Button>
              <Button kind="danger" onClick={remove}>{t.chat.unqueue}</Button>
            </div>
          </article>;
        }}
      </For>
      <Show when={!trash().length && !missingMessages().length}><p class="hint">{t.trash.empty}</p></Show>
      <For each={trash()} keyed={(item) => item.id}>
        {(item) => {
          const name = () => item().name || t.side.untitled;
          const remove = async () => {
            const { id, at, count } = item();
            if (await confirm(t.trash.confirm(name(), count), t.trash.purge)) purge(id, at);
          };
          return (
            <article class="trash-entry">
              <span class="muted">{item().machine} · {t.trash.kind[item().kind]} · {clockTime(item().at)}</span>
              <strong>{name()}</strong>
              <Show when={item().count}><span>{t.trash.includes(item().count)}</span></Show>
              <Show when={item().parent}><span class="muted">{t.trash.parent}</span></Show>
              <div>
                <Button disabled={offline() || !!item().parent} onClick={() => restore(item().id)}>{t.trash.restore}</Button>
                <Button kind="danger" disabled={offline()} onClick={remove}>{t.trash.purge}</Button>
              </div>
            </article>
          );
        }}
      </For>
    </Dialog>
  );
}
