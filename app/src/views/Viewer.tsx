// A closer look, over the workbench: a file from a session's machine, or
// diffs.

import { createMemo, createSignal, createEffect, For, Match, onSettled, Show, Switch } from "solid-js";
import type { JSX } from "@solidjs/web";

import { compactBytes } from "../lib/format";
import { createLoad } from "../lib/load";
import { highlightCode } from "../lib/markdown";
import { fileType } from "../lib/filetypes";
import { baseName, extension } from "../lib/paths";
import type { FileDiff } from "../proto";
import { fileOf, reloadFile, type LoadedFile } from "../state/files";
import { query } from "../state/sessions";
import type { Viewing } from "../state/ui";
import { t } from "../strings";
import { Diff } from "./Diff";
import { Markdown } from "./Markdown";
import { FileIcon } from "./fileicon";
import { Dialog, IconButton } from "./ui";

/** Text beyond this is not shown; the file can still be downloaded. */
const TEXT_LIMIT = 400_000;

export function Viewer(props: { viewing: Viewing; onClose: () => void }): JSX.Element {
  const title = () => (props.viewing.kind === "file" ? baseName(props.viewing.path) : props.viewing.title);
  return (
    <Dialog title={title()} onClose={props.onClose} wide>
      <Switch>
        <Match when={props.viewing.kind === "file" && props.viewing} keyed>
          {(file) => <FileView sessionId={file.sessionId} path={file.path} />}
        </Match>
        <Match when={props.viewing.kind === "diff" && props.viewing} keyed>
          {(diff) => <DiffList diffs={diff.diffs} />}
        </Match>
        <Match when={props.viewing.kind === "git" && props.viewing} keyed>
          {(git) => <GitDiffs sessionId={git.sessionId} query={git.query} />}
        </Match>
      </Switch>
    </Dialog>
  );
}

function DiffList(props: { diffs: FileDiff[] }): JSX.Element {
  return (
    <div class="viewer-diffs">
      <For each={props.diffs} fallback={<p class="hint">{t.viewer.noChanges}</p>}>
        {(diff) => <Diff diff={diff} />}
      </For>
    </div>
  );
}

function GitDiffs(props: { sessionId: string; query: Extract<Viewing, { kind: "git" }>["query"] }): JSX.Element {
  const diffs = createLoad(() => query(props.sessionId, props.query, "diff").then((reply) => reply.diffs));
  onSettled(diffs.reload);
  return (
    <Show when={diffs.data()} fallback={<p class="hint">{diffs.problem() || t.chat.loading}</p>}>
      {(loaded) => <DiffList diffs={loaded()} />}
    </Show>
  );
}

function FileView(props: { sessionId: string; path: string }): JSX.Element {
  const state = () => fileOf(props.sessionId, props.path);
  const file = () => {
    const current = state();
    return current.status === "ready" ? current.file : undefined;
  };
  return (
    <div class="viewer-file">
      <header class="viewer-bar">
        <FileIcon path={props.path} />
        <code>{file()?.path ?? props.path}</code>
        <Show when={file()}>{(loaded) => <span class="muted">{compactBytes(loaded().size)}</span>}</Show>
        <span class="grow" />
        <Show when={file()?.url}>
          {(url) => (
            <a class="btn btn-plain" href={url()} download={baseName(props.path)}>
              {t.viewer.download}
            </a>
          )}
        </Show>
        <IconButton icon="refresh" label={t.viewer.reload} onClick={() => reloadFile(props.sessionId, props.path)} />
      </header>
      <Switch>
        <Match when={state().status === "loading"}>
          <p class="hint">{t.chat.loading}</p>
        </Match>
        <Match when={state().status === "failed" && state()} keyed>
          {(failed) => <p class="hint problem">{failed.status === "failed" ? failed.reason : ""}</p>}
        </Match>
        <Match when={file()} keyed>
          {(loaded) => <FileBody file={loaded} sessionId={props.sessionId} />}
        </Match>
      </Switch>
    </div>
  );
}

function FileBody(props: { file: LoadedFile; sessionId: string }): JSX.Element {
  const kind = createMemo(() => {
    const { mime, blob } = props.file;
    if (!blob) return "large";
    if (mime.startsWith("image/")) return "image";
    if (mime.startsWith("text/")) return extension(props.file.path) === "md" ? "markdown" : "text";
    return "binary";
  });
  const [text, setText] = createSignal("");
  createEffect(
    () => (kind() === "text" || kind() === "markdown" ? props.file.blob : null),
    (blob) => {
      blob
        ?.slice(0, TEXT_LIMIT)
        .text()
        .then(setText)
        .catch(() => {});
    },
  );
  const code = createMemo(() => highlightCode(text(), fileType(props.file.path).language));
  // The numbers of the lines, one a line: a last line that is empty has none.
  const numbers = createMemo(() => {
    const count = text().split("\n").length - (text().endsWith("\n") ? 1 : 0);
    return Array.from({ length: Math.max(count, 1) }, (_, at) => at + 1).join("\n");
  });
  return (
    <Switch>
      <Match when={kind() === "image"}>
        <div class="viewer-image">
          <img src={props.file.url ?? ""} alt={baseName(props.file.path)} />
        </div>
      </Match>
      <Match when={kind() === "markdown"}>
        <div class="viewer-prose">
          <Markdown text={text()} final sessionId={props.sessionId} />
        </div>
      </Match>
      <Match when={kind() === "text"}>
        <div class="viewer-code">
          <pre class="viewer-gutter" aria-hidden="true">
            {numbers()}
          </pre>
          <pre>
            <code innerHTML={code()} />
          </pre>
        </div>
        <Show when={props.file.size > TEXT_LIMIT}>
          <p class="hint">{t.viewer.cut}</p>
        </Show>
      </Match>
      <Match when={kind() === "large"}>
        <p class="hint">{t.viewer.tooLarge}</p>
      </Match>
      <Match when={kind() === "binary"}>
        <p class="hint">{t.viewer.binary}</p>
      </Match>
    </Switch>
  );
}
