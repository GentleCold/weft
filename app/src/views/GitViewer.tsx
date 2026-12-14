import { createSignal, For, onSettled, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { createLoad } from "../lib/load";
import type { Query } from "../proto";
import { query } from "../state/sessions";
import { view } from "../state/ui";
import { t } from "../strings";
import { Diff } from "./Diff";
import { FileIcon, FolderIcon } from "./fileicon";
import { Icon, IconButton } from "./ui";
import { useWorkingCopy } from "./workingCopy";

export function GitViewer(props: {
  sessionId: string; query: Query; pan: (event: PointerEvent) => void; active: boolean;
}): JSX.Element {
  const diff = createLoad(() => query(props.sessionId, props.query, "diff"));
  const commit = () => props.query.kind === "git_show" ? props.query.commit : undefined;
  const [tree, setTree] = createSignal(false);
  if (untrack(commit)) onSettled(diff.reload);
  else useWorkingCopy(untrack(() => props.sessionId), diff, { active: () => props.active });
  const open = (path: string, line?: number, before = false) => {
    const revision = before ? diff.data()?.parent : commit();
    if (before && !revision) return;
    const source = revision ? path : `${diff.data()?.root}/${path}`;
    view({ kind: "file", sessionId: props.sessionId, path: source, line, commit: revision ?? undefined });
  };
  return (
    <Show when={!diff.problem() && diff.data()} fallback={<p class="hint">{diff.problem() || t.chat.loading}</p>}>
      {(loaded) => (
        <>
          <Show when={commit()}>{(hash) => (
            <header class="viewer-bar">
              <Icon name="branch" /><code title={hash()}>{hash().slice(0, 10)}</code><span class="grow" />
              <button type="button" class="git-toggle" onClick={() => setTree((visible) => !visible)}>
                <Icon name={tree() ? "rows" : "folder"} />{tree() ? t.git.patch : t.git.snapshot}
              </button>
            </header>
          )}</Show>
          <Show when={tree() && commit()}>{(hash) => (
            <Snapshot sessionId={props.sessionId} commit={hash()} open={open} />
          )}</Show>
          <div class="dock-scroll viewer-diffs" hidden={tree()} onPointerDown={props.pan}>
            <Show when={loaded().message}><pre class="commit-message">{loaded().message}</pre></Show>
            <For each={loaded().diffs} fallback={<p class="hint">{t.viewer.noChanges}</p>}>
              {(file) => (
                <Diff diff={file} onOpen={() => open(file.path, undefined, /^@@ -\d+(?:,\d+)? \+0,0 @@/.test(file.patch))}
                  onLine={(line, before) => open(file.path, line, before)} />
              )}
            </For>
          </div>
        </>
      )}
    </Show>
  );
}

function Snapshot(props: { sessionId: string; commit: string; open: (path: string) => void }): JSX.Element {
  let path = "";
  const dir = createLoad(() => query(props.sessionId, { kind: "git_tree", commit: props.commit, path }, "dir"));
  const browse = (next: string) => {
    path = next;
    dir.reload();
  };
  onSettled(dir.reload);
  return (
    <div class="dock-scroll snapshot">
      <Show when={dir.busy()}><p class="hint">{t.chat.loading}</p></Show>
      <Show when={dir.problem()}><p class="hint problem">{dir.problem()}</p></Show>
      <Show when={dir.data()}>{(current) => (
        <>
          <header class="viewer-bar">
            <IconButton icon="home" label={t.git.snapshot} onClick={() => browse("")} />
            <Show when={current().path}>
              <IconButton icon="up" label=".." onClick={() => browse(current().path.split("/").slice(0, -1).join("/"))} />
            </Show>
            <code>/{current().path}</code>
          </header>
          <For each={current().entries} keyed={(file) => file.name} fallback={<p class="hint">{t.git.emptyTree}</p>}>
            {(file) => (
              <button type="button" class="row-line" onClick={() => {
                const next = [current().path, file().name].filter(Boolean).join("/");
                if (file().dir) browse(next);
                else props.open(next);
              }}>
                <Show when={file().dir} fallback={<FileIcon path={file().name} />}><FolderIcon /></Show>
                <bdi class="row-name">{file().name}</bdi>
              </button>
            )}
          </For>
        </>
      )}</Show>
    </div>
  );
}
