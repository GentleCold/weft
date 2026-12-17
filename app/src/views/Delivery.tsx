// The two ends share a message id. Until a queued message reaches the
// transcript its outbound link opens the thread with the queue in view.
import { Show } from "solid-js";
import { clockTime } from "../lib/format";
import type { Formation } from "../proto";
import { linkedThread } from "../state/references";
import { type Body } from "../state/sessions";
import { seek, select } from "../state/ui";
import { t } from "../strings";
import { CopyMessage, Icon } from "./ui";

export function PeerLink(props: {
  sessionId: string;
  peer: string;
  message?: string;
  outgoing?: boolean;
  formation?: Formation;
  originalTitle?: string;
  completed?: boolean;
}) {
  const thread = () => linkedThread(props.sessionId, props.peer);
  const open = () => {
    if (!thread()) return;
    if (props.message) seek(props.peer, props.message);
    else select(props.peer);
  };
  const title = () => thread()?.title || props.originalTitle || (thread() ? t.side.untitled : t.thread.unavailable);
  const prefix = () => {
    if (props.formation === "fork") return props.completed ? t.wake.forked : t.wake.fork;
    if (props.formation === "create") return props.completed ? t.wake.created : t.wake.create;
    return props.outgoing ? t.thread.to : t.thread.from;
  };
  return <button class={{ "peer-link": true, archived: !!thread()?.archived }} type="button"
    title={thread()?.archived ? t.side.readOnly : title()} disabled={!thread()} onClick={open}>
    <Icon name={props.formation === "fork" ? "fork" : props.formation ? "plus" : "shuttle"} />
    {prefix()}
    <bdi>{title()}</bdi>
  </button>;
}

export function Dispatch(props: { sessionId: string; id: string; at: number; body: Body<"dispatch"> }) {
  const status = () => props.body.status;
  const delivered = () => ["started", "interrupted", "steered"].includes(status());
  const activity = () => {
    if (!props.body.formation) return t.thread.status[status()];
    if (status() === "sending") return t.wake.creating;
    if (status() === "failed") return t.wake.createFailed;
    if (!delivered()) return t.thread.status[status()];
    const state = linkedThread(props.sessionId, props.body.thread)?.state;
    return state ? t.state[state] : "";
  };
  return <article class={{ "thread-dispatch": true, formation: !!props.body.formation }} data-status={status()}>
    <header>
      <PeerLink sessionId={props.sessionId} peer={props.body.thread} formation={props.body.formation}
        originalTitle={props.body.formation ? props.body.text : undefined} completed={delivered()}
        message={delivered() && !props.body.formation ? props.id : undefined} outgoing />
      <Show when={!props.body.formation}><span>{t.thread.mode[props.body.mode]}</span></Show>
      <strong role="status">{activity()}</strong>
      <Show when={props.at}><time>{clockTime(props.at)}</time></Show>
      <Show when={!props.body.formation}><CopyMessage compact text={() => props.body.text} /></Show>
    </header>
    <Show when={!props.body.formation && props.body.text}>
      <Show when={props.body.text.length > 240} fallback={<p>{props.body.text}</p>}>
        <details>
          <summary>{t.item.details}</summary>
          <p>{props.body.text}</p>
        </details>
      </Show>
    </Show>
  </article>;
}
