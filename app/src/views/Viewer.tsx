// The viewer: the files, diffs and terminals that were opened, one of them
// showing, each under its tab. It stands beside the sessions where the window has
// the room and lies over them where it has not.

import { createMemo, createSignal, createEffect, For, Match, onSettled, Show, Switch } from "solid-js";
import type { JSX } from "@solidjs/web";

import { compactBytes, escapeHtml } from "../lib/format";
import { createLoad } from "../lib/load";
import { fileProse, highlightCode } from "../lib/markdown";
import { fileType } from "../lib/filetypes";
import { byId } from "../lib/list";
import { baseName, extension } from "../lib/paths";
import { classify, symbolAt } from "../lib/symbols";
import type { FileDiff, LineHit } from "../proto";
import { fileOf, reloadFile, type LoadedFile } from "../state/files";
import { hub } from "../state/hub";
import { isPinned, showPicture, temporaryPins, togglePicture } from "../state/pictures";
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
  type Picture,
  showView,
  view,
  viewing,
  type Viewing,
} from "../state/ui";
import { t } from "../strings";
import { Diff } from "./Diff";
import { GitViewer } from "./GitViewer";
import { Markdown } from "./Markdown";
import { TerminalView } from "./Terminal";
import { FileIcon } from "./fileicon";
import { DragLine, Icon, IconButton } from "./ui";

/** Text beyond this is not shown; the file can still be downloaded. */
const TEXT_LIMIT = 400_000;
const COLOUR_LIMIT = 100_000;

/** What a tab is called, and what it says when pointed at. */
function nameOf(one: Viewing): { name: string; full: string } {
  if (one.kind === "file") {
    const revision = one.commit ? ` · ${one.commit.slice(0, 8)}` : "";
    return { name: (one.name ?? baseName(one.path)) + revision, full: one.path + revision };
  }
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
                  <Show when={file.commit} fallback={<FileView
                    sessionId={file.sessionId}
                    path={file.path}
                    name={file.name ?? baseName(file.path)}
                    siblings={file.siblings}
                    line={file.line}
                  />}>
                    {(commit) => <HistoricalFile sessionId={file.sessionId} path={file.path} commit={commit()} line={file.line} />}
                  </Show>
                )}
              </Match>
              <Match when={one.kind === "diff" && one} keyed>
                {(diff) => <DiffList diffs={diff.diffs} />}
              </Match>
              <Match when={one.kind === "git" && one} keyed>
                {(git) => <GitViewer sessionId={git.sessionId} query={git.query} pan={pan} active={one === viewing()} />}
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
  if (target.closest("a, button, input, img, .diagram, summary, .viewer-code code")) return;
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

function HistoricalFile(props: { sessionId: string; path: string; commit: string; line?: number }): JSX.Element {
  const source = createLoad(() => query(props.sessionId, { kind: "git_blob", path: props.path, commit: props.commit }, "source"));
  onSettled(source.reload);
  return (
    <Show when={source.data()} fallback={<p class="hint">{source.problem() || t.chat.loading}</p>}>
      {(loaded) => (
        <>
          <header class="viewer-bar"><Icon name="branch" /><code>{props.commit.slice(0, 8)} · {props.path}</code></header>
          <div class="dock-scroll viewer-file" data-kind="text">
            <Listing {...props} text={loaded().text} />
          </div>
        </>
      )}
    </Show>
  );
}

function FileView(props: {
  sessionId: string; path: string; name: string; line?: number; siblings?: Picture[];
}): JSX.Element {
  const state = () => fileOf(props.sessionId, props.path);
  const pinned = () => isPinned(props.sessionId, props.path);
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
        <Show when={file()?.url && file()?.mime.startsWith("image/")}>
          <IconButton icon="pin" on={pinned()} label={pinned() ? t.zoom.unpin : t.zoom.pin}
            onClick={() => togglePicture(props.sessionId, { path: props.path, label: props.name })} />
        </Show>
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
      <Show when={temporaryPins() && file()?.mime.startsWith("image/")}>
        <p class="hint problem" role="status">{t.zoom.temporary}</p>
      </Show>
      <Switch>
        <Match when={state().status === "loading"}>
          <p class="hint">{t.chat.loading}</p>
        </Match>
        <Match when={state().status === "failed" && state()} keyed>
          {(failed) => <p class="hint problem">{failed.status === "failed" ? failed.reason : ""}</p>}
        </Match>
        <Match when={file()} keyed>
          {(loaded) => <FileBody file={loaded} sessionId={props.sessionId} line={props.line}
            enlarge={() => showPicture(props.sessionId, props.path, props.name, props.siblings)} />}
        </Match>
      </Switch>
    </>
  );
}

function Listing(props: { text: string; path: string; sessionId: string; line?: number; commit?: string }): JSX.Element {
  const [term, setTerm] = createSignal("");
  const [mark, setMark] = createSignal<number>();
  const [hits, setHits] = createSignal<ReturnType<typeof classify>>();
  const [message, setMessage] = createSignal("");
  let request = 0;
  const clear = () => { request++; setHits(undefined); setMessage(""); setTerm(""); };
  const jump = (hit: LineHit) => {
    clear();
    if (hit.path === props.path) setMark(hit.line);
    else view({ kind: "file", sessionId: props.sessionId, path: hit.path, line: hit.line, commit: props.commit });
  };
  const search = async (name: string) => {
    const run = ++request;
    setTerm(name);
    if (/^\d+$/.test(name)) {
      setMark(Math.max(1, Math.min(Number(name), lineCount())));
      clear();
      return;
    }
    if (!/^[$_\p{ID_Start}][$\p{ID_Continue}]*$/u.test(name)) return;
    const local: LineHit[] = [];
    for (const [index, text] of props.text.split("\n").entries()) {
      if (text.includes(name)) local.push({ path: props.path, text: text.trim(), line: index + 1 });
      if (local.length === 200) break;
    }
    setHits(classify(name, local));
    setMessage(t.git.searching);
    try {
      const reply = await query(props.sessionId, { kind: "symbols", name, commit: props.commit ?? null }, "lines");
      if (run !== request) return;
      const result = classify(name, [...local, ...reply.lines.filter((hit) => hit.path !== props.path)]);
      setHits(result);
      const any = result.definitions.length || result.references.length;
      setMessage(reply.more ? t.git.partial : any ? "" : t.git.none);
    } catch (error) {
      if (run === request) setMessage((error as Error).message);
    }
  };
  const results = (title: string, entries: LineHit[]) => (
    <Show when={entries.length}>
      <strong>{title} · {entries.length}</strong>
      <For each={entries}>{(hit) => (
        <button type="button" title={hit.path} onClick={() => jump(hit)}>
          <small>{baseName(hit.path)}:{hit.line}</small><code>{hit.text}</code>
        </button>
      )}</For>
    </Show>
  );
  const code = createMemo(() =>
    props.text.length > COLOUR_LIMIT
      ? escapeHtml(props.text)
      : highlightCode(props.text, fileType(props.path).language),
  );
  const lineCount = createMemo(() => {
    const count = props.text.split("\n").length - (props.text.endsWith("\n") ? 1 : 0);
    return Math.max(count, 1);
  });
  const numbers = createMemo(() => Array.from({ length: lineCount() }, (_, at) => at + 1).join("\n"));
  let listing!: HTMLDivElement;
  createEffect(
    () => (props.text ? (mark() ?? props.line ?? 0) : 0),
    (line) => {
      if (!line) return;
      const frame = requestAnimationFrame(() => {
        const mark = listing.querySelector<HTMLElement>(".viewer-mark");
        const room = listing.closest<HTMLElement>(".dock-scroll");
        if (!mark || !room) return;
        room.scrollTop += mark.getBoundingClientRect().top - room.getBoundingClientRect().top - room.clientHeight * 0.3;
      });
      return () => cancelAnimationFrame(frame);
    },
  );
  return (
    <>
    <div class="code-nav">
      <form onSubmit={(event) => { event.preventDefault(); void search(term().trim()); }}>
        <input placeholder={t.git.locate} aria-label={t.git.locate} value={term()} maxlength={160}
          onInput={(event) => { clear(); setTerm(event.currentTarget.value); }} />
        <button type="submit">{t.git.go}</button>
        <span class="muted">{t.git.hint}</span>
        <Show when={hits()}><IconButton icon="close" label={t.common.close} onClick={clear} /></Show>
      </form>
      <Show when={hits()}>{(found) => (
        <div class="code-hits">
          {results(t.git.definitions, found().definitions)}
          {results(t.git.references, found().references)}
          <Show when={message()}><p class="hint">{message()}</p></Show>
        </div>
      )}</Show>
    </div>
    <div class="viewer-code" ref={listing}>
      <pre class="viewer-gutter" aria-hidden="true">
        {numbers()}
      </pre>
      <pre>
        <code innerHTML={code()} onClick={(event) => {
          const name = symbolAt(event);
          if (name) void search(name);
        }} />
      </pre>
      <Show when={mark() ?? props.line}>{(line) => <div class="viewer-mark" style={{ "--line": line() }} />}</Show>
    </div>
    </>
  );
}

function FileBody(props: { file: LoadedFile; sessionId: string; line?: number; enlarge: () => void }): JSX.Element {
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
  return (
    <div class="dock-scroll viewer-file" data-kind={kind()} onPointerDown={pan} aria-label={t.viewer.pan}>
      <Switch>
        <Match when={kind() === "image"}>
          <div class="viewer-image">
            <img
              src={props.file.url ?? ""}
              alt={baseName(props.file.path)}
              onClick={props.enlarge}
            />
          </div>
        </Match>
        <Match when={kind() === "markdown"}>
          <div class="viewer-prose">
            <Markdown text={fileProse(text())} final sessionId={props.sessionId} />
          </div>
        </Match>
        <Match when={kind() === "text"}>
          <Listing text={text()} sessionId={props.sessionId} path={props.file.path} line={props.line} />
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
