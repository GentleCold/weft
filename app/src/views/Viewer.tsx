// The viewer: the files, diffs and terminals that were opened, one of them
// showing, each under its tab. It stands beside the sessions where the window has
// the room and lies over them where it has not.

import { createMemo, createSignal, createEffect, For, Match, onSettled, Show, Switch } from "solid-js";
import type { JSX } from "@solidjs/web";

import { compactBytes } from "../lib/format";
import { createLoad } from "../lib/load";
import { fileProse, highlightCode } from "../lib/markdown";
import { fileType } from "../lib/filetypes";
import { byId } from "../lib/list";
import { baseName, extension } from "../lib/paths";
import type { FileDiff } from "../proto";
import { fileOf, reloadFile, type LoadedFile } from "../state/files";
import { hub } from "../state/hub";
import { content, query } from "../state/sessions";
import {
  canMoveDock,
  closeView,
  dockBelow,
  moveDock,
  closeViews,
  docked,
  opened,
  resizeDock,
  setZoomed,
  showView,
  viewing,
  type Viewing,
} from "../state/ui";
import { t } from "../strings";
import { Diff } from "./Diff";
import { Markdown } from "./Markdown";
import { TerminalView } from "./Terminal";
import { FileIcon } from "./fileicon";
import { DragLine, Icon, IconButton } from "./ui";

/** Text beyond this is not shown; the file can still be downloaded. */
const TEXT_LIMIT = 400_000;

/** What a tab is called, and what it says when pointed at. */
function nameOf(one: Viewing): { name: string; full: string } {
  if (one.kind === "file") return { name: one.name ?? baseName(one.path), full: one.path };
  if (one.kind === "terminal") {
    const machine = byId(hub.machines, one.machineId)?.name ?? "";
    const at = content.terminals[one.machineId]?.findIndex((entry) => entry.id === one.termId) ?? -1;
    const label = at < 0 ? t.term.name : t.term.numbered(at + 1);
    return { name: `${machine} · ${label}`, full: `${machine} · ${one.cwd}` };
  }
  // Diffs of one file go by the file; a commit goes by its line.
  const file = one.kind === "diff" || one.query.kind === "git_diff";
  return { name: file ? baseName(one.title) : one.title, full: one.title };
}

export function Viewer(): JSX.Element {
  let tabs!: HTMLDivElement;
  // The tab of what shows is in view among the tabs.
  let frame = 0;
  const reveal = () => {
    frame ||= requestAnimationFrame(() => {
      frame = 0;
      const on = tabs.querySelector<HTMLElement>(".dock-tab.on");
      if (!on) return;
      const past = on.offsetLeft + on.offsetWidth - tabs.clientWidth;
      if (on.offsetLeft < tabs.scrollLeft) tabs.scrollLeft = on.offsetLeft;
      else if (past > tabs.scrollLeft) tabs.scrollLeft = past;
    });
  };
  createEffect(viewing, reveal);
  onSettled(() => {
    // A viewer that lies over the sessions is left with Escape, as a dialog is.
    const onKey = (event: KeyboardEvent) => {
      // In a terminal the key is the shell's.
      const typed = event.target instanceof Element && event.target.closest(".term");
      if (event.key === "Escape" && !typed && !docked() && !document.querySelector(".scrim")) closeViews();
    };
    window.addEventListener("keydown", onKey);
    const watcher = new ResizeObserver(reveal);
    watcher.observe(tabs);
    return () => {
      window.removeEventListener("keydown", onKey);
      watcher.disconnect();
      cancelAnimationFrame(frame);
    };
  });
  return (
    <aside class={{ dock: true, over: !docked() }}>
      <Show when={docked()}>
        <DragLine
          class="dock-line"
          title={t.viewer.resize}
          horizontal={dockBelow()}
          edge={(line) => line.parentElement!.getBoundingClientRect()[dockBelow() ? "top" : "left"]}
          onMove={(line, position, keep) => {
            const dock = line.parentElement!;
            const from = dock.previousElementSibling!.getBoundingClientRect()[dockBelow() ? "top" : "left"];
            const end = dock.getBoundingClientRect()[dockBelow() ? "bottom" : "right"];
            resizeDock((end - position) / (end - from), keep);
          }}
          onReset={() => resizeDock(0.5, true)}
        />
      </Show>
      <header class="dock-head">
        <span class="only-narrow">
          <IconButton icon="back" label={t.chat.back} onClick={closeViews} />
        </span>
        <div class="dock-tabs" role="tablist" ref={tabs}>
          <For each={opened()}>
            {(one) => (
              <div
                class={{ "dock-tab": true, on: one === viewing() }}
                onAuxClick={(event) => event.button === 1 && closeView(one)}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={one === viewing() ? "true" : "false"}
                  title={nameOf(one).full}
                  onClick={() => showView(one)}
                >
                  <FileIcon path={one.kind === "terminal" ? "shell.sh" : nameOf(one).name} />
                  <span class="dock-name">{nameOf(one).name}</span>
                  <Show when={one.kind === "diff" || one.kind === "git"}>
                    <span class="dock-kind">±</span>
                  </Show>
                </button>
                <button type="button" class="dock-shut" aria-label={t.common.close} onClick={() => closeView(one)}>
                  <Icon name="close" />
                </button>
              </div>
            )}
          </For>
        </div>
        <Show when={canMoveDock()}>
          <IconButton icon={dockBelow() ? "columns" : "rows"}
            label={dockBelow() ? t.viewer.beside : t.viewer.below} onClick={moveDock} />
        </Show>
        <span class="not-narrow">
          <IconButton icon="close" label={t.viewer.closeAll} onClick={closeViews} />
        </span>
      </header>
      <For each={opened()}>
        {(one) => (
          <section class="dock-view" hidden={one !== viewing()}>
            <Switch>
              <Match when={one.kind === "file" && one} keyed>
                {(file) => (
                  <FileView
                    sessionId={file.sessionId}
                    path={file.path}
                    name={file.name ?? baseName(file.path)}
                    line={file.line}
                  />
                )}
              </Match>
              <Match when={one.kind === "diff" && one} keyed>
                {(diff) => <DiffList diffs={diff.diffs} />}
              </Match>
              <Match when={one.kind === "git" && one} keyed>
                {(git) => <GitDiffs sessionId={git.sessionId} query={git.query} />}
              </Match>
              <Match when={one.kind === "terminal" && one} keyed>
                {(terminal) => (
                  <TerminalView
                    terminal={terminal}
                    onShut={() => closeView(terminal)}
                  />
                )}
              </Match>
            </Switch>
          </section>
        )}
      </For>
    </aside>
  );
}

function pan(event: PointerEvent): void {
  if (event.pointerType !== "mouse" || event.button !== 0 || event.shiftKey) return;
  const target = event.target as Element;
  if (target.closest("a, button, input, img, summary")) return;
  const room = event.currentTarget as HTMLElement;
  const across = target.closest<HTMLElement>(".diff-lines, .viewer-prose pre") ?? room;
  if (room.scrollHeight <= room.clientHeight && across.scrollWidth <= across.clientWidth) return;
  const box = room.getBoundingClientRect();
  if (event.clientX - box.left >= room.clientWidth || event.clientY - box.top >= room.clientHeight) return;
  event.preventDefault();
  const left = across.scrollLeft + event.clientX;
  const top = room.scrollTop + event.clientY;
  room.setPointerCapture(event.pointerId);
  room.classList.add("panning");
  const move = (next: PointerEvent) => {
    across.scrollLeft = left - next.clientX;
    room.scrollTop = top - next.clientY;
  };
  room.addEventListener("pointermove", move);
  room.addEventListener("lostpointercapture", () => {
    room.removeEventListener("pointermove", move);
    room.classList.remove("panning");
  }, { once: true });
}

function DiffList(props: { diffs: FileDiff[] }): JSX.Element {
  return (
    <div class="dock-scroll viewer-diffs" onPointerDown={pan} aria-label={t.viewer.pan}>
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

function FileView(props: { sessionId: string; path: string; name: string; line?: number }): JSX.Element {
  const state = () => fileOf(props.sessionId, props.path);
  const file = () => {
    const current = state();
    return current.status === "ready" ? current.file : undefined;
  };
  const path = () => file()?.path ?? props.path;
  /** Where the file is: from the session's directory when it is under it. */
  const crumbs = () => {
    const cwd = byId(hub.sessions, props.sessionId)?.cwd;
    const under = cwd && path().startsWith(cwd) && /^[\\/]/.test(path().slice(cwd.length));
    return under ? path().slice(cwd.length).split(/[\\/]/).filter(Boolean) : [path()];
  };
  return (
    <>
      <header class="viewer-bar">
        <FileIcon path={props.path} />
        <code title={path()}>
          <bdi>
            <For each={crumbs().slice(0, -1)}>{(part) => <span class="viewer-crumb">{part}</span>}</For>
            {crumbs().at(-1)}
          </bdi>
        </code>
        <Show when={file()}>{(loaded) => <span class="muted">{compactBytes(loaded().size)}</span>}</Show>
        <span class="grow" />
        <Show when={file()?.url}>
          {(url) => (
            <a
              class="icon-btn"
              href={url()}
              download={props.name}
              title={t.viewer.download}
              aria-label={t.viewer.download}
            >
              <Icon name="download" />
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
          {(loaded) => <FileBody file={loaded} sessionId={props.sessionId} line={props.line} />}
        </Match>
      </Switch>
    </>
  );
}

function FileBody(props: { file: LoadedFile; sessionId: string; line?: number }): JSX.Element {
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
  // The line that was asked for: marked, and brought into the upper part of
  // the viewer once the text is there. A file shown as prose has no lines.
  let listing: HTMLDivElement | undefined;
  createEffect(
    () => (props.line && kind() === "text" && text() ? props.line : 0),
    (line) => {
      if (!line) return;
      const frame = requestAnimationFrame(() => {
        const mark = listing?.querySelector<HTMLElement>(".viewer-mark");
        const room = listing?.closest<HTMLElement>(".dock-scroll");
        if (!mark || !room) return;
        room.scrollTop += mark.getBoundingClientRect().top - room.getBoundingClientRect().top - room.clientHeight * 0.3;
      });
      return () => cancelAnimationFrame(frame);
    },
  );
  return (
    <div class="dock-scroll viewer-file" data-kind={kind()} onPointerDown={pan} aria-label={t.viewer.pan}>
      <Switch>
        <Match when={kind() === "image"}>
          <div class="viewer-image">
            <img
              src={props.file.url ?? ""}
              alt={baseName(props.file.path)}
              onClick={() =>
                setZoomed({ kind: "image", url: props.file.url ?? "", label: baseName(props.file.path) })
              }
            />
          </div>
        </Match>
        <Match when={kind() === "markdown"}>
          <div class="viewer-prose">
            <Markdown text={fileProse(text())} final sessionId={props.sessionId} />
          </div>
        </Match>
        <Match when={kind() === "text"}>
          <div class="viewer-code" ref={listing}>
            <pre class="viewer-gutter" aria-hidden="true">
              {numbers()}
            </pre>
            <pre>
              <code innerHTML={code()} />
            </pre>
            <Show when={props.line}>{(line) => <div class="viewer-mark" style={{ "--line": line() }} />}</Show>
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
    </div>
  );
}
