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

export function PeerLink(props: { sessionId: string; peer: string; message?: string; outgoing?: boolean; formation?: Formation }) {
  const thread = () => linkedThread(props.sessionId, props.peer);
  const open = () => {
    if (!thread()) return;
    if (props.message) seek(props.peer, props.message);
    else select(props.peer);
  };
  const title = () => thread() ? thread()?.title || t.side.untitled : t.thread.unavailable;
  return <button class={{ "peer-link": true, archived: !!thread()?.archived }} type="button"
    title={thread()?.archived ? t.side.readOnly : title()} disabled={!thread()} onClick={open}>
    <Icon name={props.formation === "fork" ? "fork" : props.formation ? "plus" : "shuttle"} />
    {props.formation ? props.formation === "fork" ? t.wake.fork : t.wake.create : props.outgoing ? t.thread.to : t.thread.from}
    <bdi>{title()}</bdi>
  </button>;
}

export function Dispatch(props: { sessionId: string; id: string; at: number; body: Body<"dispatch"> }) {
  const status = () => props.body.status;
  const delivered = () => ["started", "interrupted", "steered"].includes(status());
  const activity = () => {
    const state = linkedThread(props.sessionId, props.body.thread)?.state;
    return state ? t.state[state] : props.body.formation === "fork" ? t.wake.forked : t.wake.created;
  };
  return <article class="thread-dispatch" data-status={status()}>
    <header>
      <PeerLink sessionId={props.sessionId} peer={props.body.thread} formation={props.body.formation}
        message={delivered() && !props.body.formation ? props.id : undefined} outgoing />
      <Show when={!props.body.formation}><span>{t.thread.mode[props.body.mode]}</span></Show>
      <strong role="status">{props.body.formation && delivered()
        ? activity() : t.thread.status[status()]}</strong>
      <Show when={props.at}><time>{clockTime(props.at)}</time></Show>
      <CopyMessage compact text={() => props.body.text} />
    </header>
    <Show when={!props.body.formation || !linkedThread(props.sessionId, props.body.thread)?.title}>
      <p>{props.body.text}</p>
    </Show>
  </article>;
}
