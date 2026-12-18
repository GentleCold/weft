// The files that go with a message of the user: in the message box before
// it is sent, and in the message after.

import { For, Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import { compactBytes } from "../lib/format";
import type { Attachment } from "../proto";
import { fileOf } from "../state/files";
import { showPicture } from "../state/pictures";
import { view } from "../state/ui";
import { FileIcon } from "./fileicon";
import { previewVisibility } from "./visibility";

/** A larger picture is not fetched to be shown small: it opens on a click. */
const PREVIEW_LIMIT = 4 << 20;

const described = (name: string, size: number) => `${name} · ${compactBytes(size)}`;

/** The files a message took along: pictures as they look, the rest by name. */
export function SentFiles(props: { sessionId: string; attachments: Attachment[] }): JSX.Element {
  return (
    <div class="sent-files">
      <For each={props.attachments}>{(sent) => <SentFile sessionId={props.sessionId} sent={sent} />}</For>
    </div>
  );
}

export function SentFile(props: { sessionId: string; sent: Attachment }): JSX.Element {
  const preview = previewVisibility();
  const shown = () => props.sent.mime.startsWith("image/") && props.sent.size <= PREVIEW_LIMIT;
  const url = () => {
    if (!shown()) return null;
    const state = fileOf(props.sessionId, props.sent.path, preview.visible());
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
        ref={preview.ref}
        class="thumb sent-picture"
        title={described(props.sent.name, props.sent.size)}
        onClick={(event) => {
          const { path, name } = props.sent;
          if (url()) showPicture(props.sessionId, { path, name, label: name }, event.currentTarget.querySelector("img"));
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
