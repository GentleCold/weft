// One reading surface. Other files, reviews and terminals stay mounted so
// switching preserves selections, unsent comments and terminal buffers.

import { createMemo, createSignal, createEffect, Errored, For, Match, onSettled, Show, Switch } from "solid-js";
import type { JSX } from "@solidjs/web";

import { Download, downloadReady } from "./Download";
import { DocumentView } from "./DocumentView";
import { videoPath } from "../lib/filetypes";
import { formatOf } from "../lib/documents";
import { captureDrag } from "../lib/drag";

import { compactBytes } from "../lib/format";
import { createLoad } from "../lib/load";
import { fileProse } from "../lib/markdown";
import { Review } from "./Review";
import { Listing } from "./Listing";
import { baseName, extension } from "../lib/paths";
import type { FileDiff } from "../proto";
import { fileLayout } from "../state/fileLayout";
import { fileOf, reloadFile, watchPrototype, type LoadedFile } from "../state/files";
import { reportInterruptedSave, savingFile } from "../state/download";
import { isPinned, showPicture, togglePicture } from "../state/pictures";
import { query, reachable } from "../state/sessions";
import {
  narrow,
  currentVisit, historySize, jumpBack, jumpForward, requested,
  modal,
  panelOver,
  focusedViewer,
  expandViewer,
  hideViewer,
  closeView,
  focusView,
  dockBelow,
  docked,
  opened,
  resizeDock,
  viewerLayer,
  viewing,
  type Viewing,
} from "../state/ui";
import { paneMotion } from "../lib/motion";
import { t } from "../strings";
import { FileTabs, FileArrangement, nameOf } from "./FileTabs";
import { Diff } from "./Diff";
import { GitViewer } from "./GitViewer";
import { Markdown } from "./Markdown";
import { TerminalView } from "./Terminal";
import { DragLine, Icon, IconButton } from "./ui";

/** Cover the daemon's text search range. Rich Markdown has a smaller budget. */
const TEXT_LIMIT = 1 << 20;
const PROSE_LIMIT = 400_000;

function FileTools(props: { file: FileTab }) {
  const path = () => props.file.path;
  const name = () => props.file.name ?? baseName(path());
  const id = () => props.file.sessionId;
  // The visible FileView owns the transfer. A pending save follows this tab only.
  const state = createMemo(() => fileOf(id(), path(), false));
  const loaded = () => {
    const current = state();
    return current.status === "ready" ? current.file : undefined;
  };
  const cached = () => {
    const result = state();
    return result.status === "ready" && (!!result.validation || !reachable(id()));
  };
  const fetching = () => {
    const result = state();
    return result.status === "loading" || result.status === "ready" && result.validation === "pending" && reachable(id());
  };
  const [pending, queue] = createSignal<FileTab>();
  createEffect(() => [props.file, state(), pending(), savingFile()] as const, ([tab, result, waiting, busy]) => {
    if (!waiting) return;
    if (waiting === tab && (result.status === "loading" ||
        result.status === "ready" && (result.validation === "pending" || busy))) return;
    queue(undefined);
    if (tab !== waiting || result.status !== "ready") return;
    if (result.validation === "offline") reportInterruptedSave();
    else if (result.file.blob && result.file.url) downloadReady(result.file.blob, result.file.url, name());
  });
  const pin = () => isPinned(id(), path());
  return <>
    <Show when={loaded()}>{(file) => <small class="file-size">{compactBytes(file().size)}</small>}</Show>
    <Show when={loaded()?.url && loaded()?.mime.startsWith("image/")}>
      <IconButton icon="pin" on={pin()} label={pin() ? t.zoom.unpin : t.zoom.pin}
        onClick={() => togglePicture(id(), { path: path(), label: name(), name: name() }, props.file.siblings)} />
    </Show>
    <Show when={fetching() || pending()} fallback={<Download file={loaded()} name={name()} cached={cached()} />}>
      <IconButton icon="download" on={!!pending()} disabled={!pending() && savingFile()}
        label={pending() ? t.viewer.cancelDownload : t.viewer.download}
        onClick={() => queue(pending() ? undefined : props.file)} />
      <Show when={pending()}><span role="status" class="save-status">{t.viewer.queuedDownload}</span></Show>
    </Show>
    <IconButton icon="refresh" label={t.viewer.reload} onClick={() => reloadFile(id(), path())} />
  </>;
}

const hasJumps = () => viewing()?.kind !== "terminal" && (historySize().back > 0 || historySize().forward > 0);

/** Pin the request to the visible patch, including its loading placeholder.
 * Never open a different file just because its data arrived earlier. */
export function findInReader(reader: HTMLElement) {
  const current = currentVisit();
  const list = reader.querySelector<HTMLElement>(".turn-patches");
  const target = list ? visiblePatch(list) : reader;
  if (!target) return;
  const page = reader.querySelector<HTMLElement>(".patch-page");
  let path = page?.dataset.patchPath;
  const controller = new AbortController();
  const { signal } = controller;
  const pending = reader.querySelector<HTMLInputElement>(".pending-find")!;
  let opening: HTMLButtonElement | undefined;
  let switched = false;
  let composing = false;
  const attempt = () => {
    if (pending.hidden ? !current() : document.activeElement !== pending) return true;
    if (modal() || !reader.matches(".focused") || !target.isConnected) return true;
    if (composing) return false;
    if (list && visiblePatch(list) !== target) return true;
    path ??= page?.dataset.patchPath;
    if (path !== page?.dataset.patchPath) return true;
    const tree = target.querySelector<HTMLInputElement>(
      ".snapshot input[type=search], .patch-browser:not([hidden]) :is(.patch-files:focus-within, " +
      ".patch-away ~ .patch-files) input[type=search]",
    );
    if (tree) {
      tree.focus();
      tree.select();
      return true;
    }
    const button = target.querySelector<HTMLButtonElement>(".code-find");
    if (button?.getClientRects().length) {
      if (pending.hidden) {
        button.click();
        return true;
      }
      // Wait for Solid to mount the real field before releasing the keyboard.
      const input = button.parentElement?.querySelector<HTMLInputElement>(".find-field");
      if (!input) {
        if (opening !== button) {
          opening = button;
          button.click();
        }
        return false;
      }
      const { value, selectionStart, selectionEnd } = pending;
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.focus({ preventScroll: true });
      input.setSelectionRange(selectionStart, selectionEnd);
      return true;
    }
    const source = target.querySelector<HTMLButtonElement>(".viewer-file .show-source");
    if (source && !switched) {
      switched = true;
      source.click();
    }
    if (source) return false;
    const unavailable = target.querySelector(
      ".viewer-file:not([data-kind=text]), .file-transfer[role=alert], [data-no-find]",
    );
    if (!unavailable) return false;
    const hint = reader.querySelector<HTMLElement>(".find-unavailable")!;
    hint.hidden = false;
    window.setTimeout(() => { hint.hidden = true; }, 3000);
    return true;
  };
  const stop = () => {
    observer.disconnect();
    list?.removeEventListener("wheel", stop);
    controller.abort();
    pending.hidden = true;
    pending.value = "";
  };
  const resume = () => { if (!signal.aborted && attempt()) stop(); };
  const observer = new MutationObserver(resume);
  list?.addEventListener("wheel", stop, { passive: true });
  observer.observe(target, { childList: true, subtree: true, attributeFilter: ["data-patch-path", "data-no-find"] });
  if (attempt()) stop();
  else {
    // Capture typing immediately, even when the previous focus was a composer.
    pending.hidden = false;
    pending.focus({ preventScroll: true });
    pending.addEventListener("blur", stop, { signal });
    pending.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      stop();
    }, { signal });
    pending.addEventListener("compositionstart", () => { composing = true; }, { signal });
    pending.addEventListener("compositionend", () => { composing = false; queueMicrotask(resume); }, { signal });
  }
  return stop;
}

function visiblePatch(list: HTMLElement) {
  const scope = list.getBoundingClientRect();
  const visible = Array.from(list.children).filter((patch) => {
    const box = patch.getBoundingClientRect();
    return box.bottom > scope.top && box.top < scope.bottom;
  });
  return visible.find((patch) => patch.contains(document.activeElement)) ?? visible[0];
}

export function Viewer(props: { covered: boolean }): JSX.Element {
  let body!: HTMLDivElement;
  const layout = fileLayout(() => body);
  const move = paneMotion(":scope > .dock-view");
  createEffect(() => [layout.mode(), ...opened().map(layout.slot)], () => move(body));
  onSettled(() => {
    // A viewer that lies over the sessions is left with Escape, as a dialog is.
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      // In a terminal the key is the shell's.
      const typed = event.target instanceof Element && event.target.closest(".term");
      if (event.ctrlKey && !event.altKey && !event.metaKey && !event.defaultPrevented && !typed &&
          event.target instanceof Element && event.target.closest(".dock") &&
          !event.target.closest("input, textarea, [contenteditable]") && (event.key === "o" || event.key === "i")) {
        event.preventDefault();
        if (event.key === "o") jumpBack();
        else jumpForward();
        return;
      }
      if (event.key === "Escape" && !event.defaultPrevented && !typed && !panelOver() && !modal() && viewerLayer()) {
        event.preventDefault();
        if (focusedViewer()) expandViewer(false);
        else hideViewer();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });
  return (
    <aside class={{ dock: true, over: !docked() }} hidden={!viewing()} inert={props.covered}
      tabindex="-1" aria-label={t.viewer.title}>
      <Show when={docked()}>
        <DragLine
          class="dock-line"
          title={t.viewer.resize}
          horizontal={dockBelow()}
          edge={(line) => line.parentElement!.getBoundingClientRect()[dockBelow() ? "top" : "left"]}
          onMove={(line, position, keep) => {
            const grid = line.closest(".workbench")!.getBoundingClientRect();
            resizeDock((dockBelow() ? grid.bottom : grid.right) - position, keep);
          }}
          onReset={() => resizeDock(null, true)}
        />
      </Show>
      <header class="dock-head">
        <span class="only-narrow">
          <IconButton icon="back" label={t.chat.back} onClick={hideViewer} />
        </span>
        <Show when={!narrow() && hasJumps()}>
          <span class="jump-controls">
            <IconButton icon="back" disabled={!historySize().back} label={t.git.back} onClick={jumpBack} />
            <IconButton icon="forward" disabled={!historySize().forward} label={t.git.forward} onClick={jumpForward} />
          </span>
        </Show>
        <Show when={viewing()}>{(tab) => <>
          <FileTabs layout={layout} />
          <Show when={tab().kind === "file" && tab() as FileTab}>{(file) =>
            <Show when={!file().commit}><FileTools file={file()} /></Show>
          }</Show>
          <Show when={opened().length > 1 || narrow() && hasJumps()}>
            <FileArrangement layout={layout} />
          </Show>
          <Show when={!narrow()}>
            <IconButton icon="fold" label={t.viewer.hide} onClick={hideViewer} />
          </Show>
        </>}</Show>
      </header>
      <div class="file-panes" ref={body} data-mode={layout.mode()} style={layout.style()}>
        <For each={opened()}>
          {(one, at) => {
            const slot = createMemo(() => layout.slot(one));
            const visible = createMemo(() => slot() >= 0);
            return (
              <section class={{ "dock-view": true, focused: one === viewing() }} hidden={!visible()}
                id={"reader-" + at()} data-slot={slot()} aria-label={nameOf(one).name} role="tabpanel"
                onPointerDown={() => focusView(one)} onFocusIn={() => focusView(one)}>
                <input class="pending-find" hidden type="text" maxlength={256} placeholder={t.git.find}
                  aria-label={t.git.find} />
                <Switch>
                  <Match when={one.kind === "file" && one} keyed>
                    {(file) => (
                      <Errored fallback={(_, reset) =>
                        <div class="file-transfer hint" role="alert">
                          {t.viewer.displayFailed}
                          <button type="button" class="git-toggle" onClick={reset}>{t.attach.retry}</button>
                        </div>
                      }>
                        <Show when={file.commit} fallback={<FileView
                          {...file}
                          target={destination(file)}
                          active={visible()}
                          name={file.name ?? baseName(file.path)}
                        />}>
                          {(commit) => <HistoricalFile {...file} active={visible()}
                            commit={commit()} target={destination(file)} />}
                        </Show>
                      </Errored>
                    )}
                  </Match>
                  <Match when={one.kind === "diff" && one} keyed>
                    {(diff) => <DiffList active={visible()} sessionId={diff.sessionId} diffs={diff.diffs} />}
                  </Match>
                  <Match when={one.kind === "git" && one} keyed>
                    {(git) => <GitViewer source={git} pan={pan} active={visible()} />}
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
                <span class="find-unavailable" role="status" hidden>{t.git.findUnavailable}</span>
                <Show when={one.kind !== "terminal" && one.kind !== "git" && one} keyed>
                  {(source) => <Review source={source} active={visible()} />}
                </Show>
              </section>
            );
          }}
        </For>
        <Show when={layout.columns()}>
          <DragLine {...layout.axis(false)} title={t.viewer.resizeFiles} />
        </Show>
        <Show when={layout.rows()}>
          <DragLine {...layout.axis(true)} title={t.viewer.resizeFiles} />
        </Show>
      </div>
    </aside>
  );
}

function pan(event: PointerEvent): void {
  if (event.pointerType !== "mouse" || event.button !== 0 || !document.documentElement.hasAttribute("data-space")) return;
  const target = event.target as Element;
  if (target.closest("a, button, input, img, video, .diagram, summary, textarea")) return;
  const room = target.closest<HTMLElement>(".document-area") ?? event.currentTarget as HTMLElement;
  const across = target.closest<HTMLElement>(".diff-lines, .viewer-prose pre") ?? room;
  if (room.scrollHeight <= room.clientHeight && across.scrollWidth <= across.clientWidth) return;
  const box = room.getBoundingClientRect();
  if (event.clientX - box.left >= room.clientWidth || event.clientY - box.top >= room.clientHeight) return;
  const finish = () => {
    room.removeEventListener("pointermove", move);
    room.removeEventListener("lostpointercapture", finish);
    room.classList.remove("panning");
  };
  if (!captureDrag(room, event, finish, true)) return;
  event.preventDefault();
  const left = across.scrollLeft + event.clientX;
  const top = room.scrollTop + event.clientY;
  room.classList.add("panning");
  const move = (next: PointerEvent) => {
    if (next.pointerId !== event.pointerId || !room.hasPointerCapture(next.pointerId)) return;
    across.scrollLeft = left - next.clientX;
    room.scrollTop = top - next.clientY;
  };
  room.addEventListener("pointermove", move);
  room.addEventListener("lostpointercapture", finish);
}

function DiffList(props: { active: boolean; sessionId: string; diffs: FileDiff[] }): JSX.Element {
  return (
    <div class="dock-scroll viewer-diffs turn-patches" onPointerDown={pan} aria-label={t.viewer.pan}>
      <For each={props.diffs} fallback={<p class="hint">{t.viewer.noChanges}</p>}>
        {(diff) => <div><Diff active={props.active} diff={diff} sessionId={props.sessionId} /></div>}
      </For>
    </div>
  );
}

type FileTab = Extract<Viewing, { kind: "file" }>;

function destination(tab: FileTab) {
  const next = requested();
  if (next?.tab === tab && next.destination.kind === "file") return next.destination;
}

function HistoricalFile(props: FileTab & { active: boolean; commit: string; target?: FileTab }): JSX.Element {
  const source = createLoad((_, signal) =>
    query(props.sessionId, { kind: "git_blob", path: props.path, commit: props.commit }, "source", signal),
    { active: () => props.active });
  return (
    <Show when={source.data()} fallback={
      <p class="hint" data-no-find={!!source.problem() || undefined}>{source.problem() || t.chat.loading}</p>
    }>
      {(loaded) => (
        <>
          <div class="dock-scroll viewer-file" data-kind="text" onPointerDown={pan} aria-label={t.viewer.pan}>
            <Listing {...props} text={loaded().text} />
          </div>
        </>
      )}
    </Show>
  );
}

function FileView(props: FileTab & { active: boolean; name: string; target?: FileTab }): JSX.Element {
  const [running, run] = createSignal(false);
  const picture = () => ({ path: props.path, label: props.name, name: props.name });
  const state = createMemo(() => fileOf(props.sessionId, props.path, props.active));
  // Fetch the reader in parallel with the file. openDocument handles import errors.
  createEffect(() => props.active && state().status === "loading" && extension(props.path) === "pdf", (pdf) => {
    if (pdf) void import("../lib/pdf").catch(() => {});
  });
  createEffect(() => [props.active, running(), state().status] as const, ([active, live, status]) => {
    if (!live) return;
    if (!active || status !== "ready") { run(false); return; }
    const stop = watchPrototype(props.sessionId, props.path);
    const leave = () => { if (document.hidden) run(false); };
    document.addEventListener("visibilitychange", leave);
    return () => { stop(); document.removeEventListener("visibilitychange", leave); };
  });
  const progress = () => {
    const current = state();
    return current.status !== "failed" ? current.progress : undefined;
  };
  const file = () => {
    const current = state();
    return current.status === "ready" ? current.file : undefined;
  };
  return (
    <>
      <Show when={state().status === "loading" || progress()}>
        <div class="file-transfer hint" data-refresh={!!file() || undefined}>
          <Show when={progress()} fallback={t.chat.loading}>
            {(part) => <>
              <progress max={part().size} value={part().received} aria-label={t.chat.loading} />
              {part().received === part().size ? t.viewer.checking :
                t.viewer.receiving(compactBytes(part().received), compactBytes(part().size), !!file())}
            </>}
          </Show>
        </div>
      </Show>
      <Switch>
        <Match when={state().status === "failed" && state()} keyed>
          {(failed) => <div class="file-transfer hint" role="alert">
            {failed.status === "failed" ? failed.reason : ""}
            <button class="git-toggle" type="button" onClick={() => reloadFile(props.sessionId, props.path)}>
              <Icon name="refresh" />{t.attach.retry}
            </button>
          </div>}
        </Match>
        {/* Keep the source reader and its find field through cache revalidation.
            Preview resources below still belong to one immutable blob. */}
        <Match when={file()}>
          {(loaded) => <FileBody {...props} file={loaded()} running={running()} run={run}
            enlarge={(image) => showPicture(props.sessionId, picture(), image, props.siblings)} />}
        </Match>
      </Switch>
    </>
  );
}

function LocalVideo(props: { active: boolean; url: string; name: string }) {
  const [failed, fail] = createSignal(false);
  let player: HTMLVideoElement | undefined;
  createEffect(() => props.active, active => {
    const pause = () => player?.pause();
    if (!active) { pause(); return; }
    const hide = () => { if (document.hidden) pause(); };
    document.addEventListener("visibilitychange", hide);
    return () => {
      document.removeEventListener("visibilitychange", hide);
      pause();
    };
  });
  return <Show when={!failed()} fallback={<p class="hint">{t.viewer.videoFailed}</p>}>
    <video ref={player} controls playsinline preload="metadata" src={props.url} aria-label={props.name}
      onError={() => fail(true)} />
  </Show>;
}

function FileBody(props: FileTab & {
  running: boolean; run: (live: boolean) => void;
  file: LoadedFile; active: boolean; name: string; target?: FileTab; enlarge: (image: HTMLImageElement) => void;
}): JSX.Element {
  const suffix = () => extension(props.file.path) || extension(props.name);
  const [source, setSource] = createSignal(() => !!props.line);
  createEffect(() => props.target, (target) => { if (target?.line) setSource(true); });
  const canReadSource = () => ["html", "htm", "csv", "tsv", "md", "markdown"].includes(suffix());
  const kind = createMemo(() => {
    const { mime, blob } = props.file;
    if (!blob) return "large";
    if (mime.startsWith("image/")) return "image";
    if (mime === "video/mp4" || mime === "video/webm" || videoPath(props.file.path)) return "video";
    if (canReadSource() && source()) return "text";
    if (formatOf(suffix())) return "document";
    if (mime.startsWith("text/")) return ["md", "markdown"].includes(suffix()) ? "markdown" : "text";
    return "binary";
  });
  createEffect(kind, value => { if (value !== "document") props.run(false); });
  const [text, setText] = createSignal("");
  const limit = () => kind() === "markdown" ? PROSE_LIMIT : TEXT_LIMIT;
  createEffect(
    () => kind() === "text" || kind() === "markdown" ? props.file.blob?.slice(0, limit()) : null,
    (blob) => {
      let current = true;
      blob?.text().then((text) => { if (current) setText(text); }).catch(() => {});
      return () => { current = false; };
    },
  );
  return (
    <div class="dock-scroll viewer-file" data-kind={kind()} onPointerDown={pan} aria-label={t.viewer.pan}>
      <Show when={canReadSource() && props.file.blob}>
        <button class={{ "git-toggle": true, "show-source": !source() }} type="button"
          onClick={() => { props.run(false); setSource(!source()); }}>
          <Icon name={source() ? "file" : "terminal"} />{source() ? t.viewer.preview : t.viewer.source}
        </button>
      </Show>
      <Switch>
        <Match when={kind() === "document" && props.file.blob} keyed>
          {(blob) => <DocumentView active={props.active} blob={blob} suffix={suffix()}
            running={props.running} run={props.run} />}
        </Match>
        <Match when={kind() === "video" && props.file.url} keyed>
          {(url) => <LocalVideo active={props.active} url={url} name={props.name} />}
        </Match>
        <Match when={kind() === "image"}>
          <div class="viewer-image">
            <img
              src={props.file.url ?? ""}
              alt={baseName(props.file.path)}
              onClick={(event) => props.enlarge(event.currentTarget)}
            />
          </div>
        </Match>
        <Match when={kind() === "markdown"}>
          <div class="viewer-prose">
            <Markdown text={fileProse(text())} final sessionId={props.sessionId} />
            <Show when={props.file.size > PROSE_LIMIT}><p class="hint">{t.viewer.cut}</p></Show>
          </div>
        </Match>
        <Match when={kind() === "text"}>
          <Listing text={text()} sessionId={props.sessionId} path={props.file.path} target={props.target}
            line={props.line} />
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
