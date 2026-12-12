// The files that go with a message of the user: in the message box before
// it is sent, and in the message after.

import { For, Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import { compactBytes } from "../lib/format";
import { UPLOAD_LIMIT, type Attachment } from "../proto";
import { detach, pendingOf, retry, type Pending } from "../state/attachments";
import { fileOf } from "../state/files";
import { setZoomed, view } from "../state/ui";
import { t } from "../strings";
import { FileIcon } from "./fileicon";
import { Icon } from "./ui";

/** A larger picture is not fetched to be shown small: it opens on a click. */
const PREVIEW_LIMIT = 4 << 20;

const described = (name: string, size: number) => `${name} · ${compactBytes(size)}`;

/** The files chosen for the message being written. */
export function PendingFiles(props: { sessionId: string }): JSX.Element {
  return (
    <Show when={pendingOf(props.sessionId).length > 0}>
      <ul class="attached">
        <For each={pendingOf(props.sessionId)}>{(held) => <PendingFile sessionId={props.sessionId} held={held} />}</For>
      </ul>
    </Show>
  );
}

function PendingFile(props: { sessionId: string; held: Pending }): JSX.Element {
  const file = () => props.held.file;
  const waiting = () => !props.held.attachment && !props.held.problem;
  return (
    <li
      class={{ attachment: true, waiting: waiting(), failed: !!props.held.problem }}
      title={props.held.problem || described(file().name, file().size)}
    >
      <Show
        when={props.held.url}
        fallback={
          <span class="attachment-file">
            <FileIcon path={file().name} />
            <span class="attachment-name">{file().name}</span>
            <span class="muted">{compactBytes(file().size)}</span>
          </span>
        }
      >
        {(url) => (
          <button
            type="button"
            class="thumb"
            aria-label={file().name}
            onClick={() => setZoomed({ kind: "image", url: url(), label: file().name })}
          >
            <img src={url()} alt="" />
          </button>
        )}
      </Show>
      {/* A file over the limit stays over it. */}
      <Show when={props.held.problem && file().size <= UPLOAD_LIMIT}>
        <button
          type="button"
          class="attachment-act retry"
          title={t.attach.retry}
          aria-label={t.attach.retry}
          onClick={() => retry(props.sessionId, props.held.key)}
        >
          <Icon name="refresh" />
        </button>
      </Show>
      <button
        type="button"
        class="attachment-act"
        title={t.attach.remove}
        aria-label={t.attach.remove}
        onClick={() => detach(props.sessionId, props.held.key)}
      >
        <Icon name="close" />
      </button>
    </li>
  );
}

/** The files a message took along: pictures as they look, the rest by name. */
export function SentFiles(props: { sessionId: string; attachments: Attachment[] }): JSX.Element {
  return (
    <div class="sent-files">
      <For each={props.attachments}>{(sent) => <SentFile sessionId={props.sessionId} sent={sent} />}</For>
    </div>
  );
}

function SentFile(props: { sessionId: string; sent: Attachment }): JSX.Element {
  const shown = () => props.sent.mime.startsWith("image/") && props.sent.size <= PREVIEW_LIMIT;
  const url = () => {
    if (!shown()) return null;
    const state = fileOf(props.sessionId, props.sent.path);
    return state.status === "ready" ? state.file.url : null;
  };
  const open = () =>
    view({ kind: "file", sessionId: props.sessionId, path: props.sent.path, name: props.sent.name });
  return (
    <Show
      when={shown()}
      fallback={
        <button type="button" class="sent-file" title={described(props.sent.name, props.sent.size)} onClick={open}>
          <FileIcon path={props.sent.name} />
          <span class="attachment-name">{props.sent.name}</span>
          <span class="muted">{compactBytes(props.sent.size)}</span>
        </button>
      }
    >
      <button
        type="button"
        class="thumb sent-picture"
        title={described(props.sent.name, props.sent.size)}
        onClick={() => {
          const source = url();
          if (source) setZoomed({ kind: "image", url: source, label: props.sent.name });
          else open();
        }}
      >
        <Show when={url()} fallback={<span class="muted">{props.sent.name}</span>}>
          {(source) => <img src={source()} alt={props.sent.name} />}
        </Show>
      </button>
    </Show>
  );
}
