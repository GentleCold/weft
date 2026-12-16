// The main screen: sessions on the left, beside them the ones that are open,
// side by side, then the files and diffs the viewer has open, and, when
// asked for, the panel about the machine of the session the user is in. A
// narrow window shows one of them at a time.

import { createEffect, createMemo, For, Match, onSettled, Show, Switch, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { followBack } from "../state/back";
import { hub, hubError, setHubError, targetOf, sessionOf } from "../state/hub";
import { content } from "../state/sessions";
import { showTerminals } from "../state/terminals";
import {
  asking,
  dialog,
  dockBelow,
  modal,
  viewerLayer,
  panelLayer,
  measureWorkplace,
  writing,
  listWidth,
  panelOver,
  showPanel,
  opened,
  focusedViewer,
  evenPanes,
  pane,
  PANE_MIN,
  PANE_HEIGHT,
  rows,
  panel,
  resize,
  selected,
  setDialog,
  setZoomed,
  floating,
  setFloating,
  shares,
  shown,
  sideWidths,
  sidebarHidden,
  toggleSidebar,
  narrow,
  viewing,
  zoomed,
} from "../state/ui";
import { t } from "../strings";
import { Chat } from "./Chat";
import { ContextDialog } from "./Context";
import { CliSessions } from "./CliSessions";
import { Panel } from "./Panel";
import { ProjectDialog } from "./ProjectDialog";
import { Search } from "./Search";
import { SessionDialog } from "./SessionDialog";
import { SettingsDialog } from "./SettingsDialog";
import { Sidebar } from "./Sidebar";
import { Confirm, DragLine } from "./ui";
import { UsageDialog } from "./Usage";
import { RecoveryDialog } from "./RecoveryDialog";
import { WorkspaceBar } from "./WorkspaceBar";
import { Viewer } from "./Viewer";
import { SaveStatus } from "./Download";
import { Zoom } from "./Zoom";

/** The line between the pane at `at` on screen and the one to its right.
 *  Dragging it moves it, as far as both panes stay of use; a double click
 *  gives every pane the same width again. */
function PaneLine(props: { at: number }): JSX.Element {
  return (
    <DragLine
      title={t.chat.resizePane}
      horizontal={rows()}
      edge={(line) => line.nextElementSibling!.getBoundingClientRect()[rows() ? "top" : "left"]}
      onMove={(line, position, keep) => {
        const first = line.previousElementSibling!.getBoundingClientRect();
        const next = line.nextElementSibling!.getBoundingClientRect();
        const extent = rows() ? "height" : "width";
        const both = first[extent] + next[extent];
        const size = first[extent] + position - next[rows() ? "top" : "left"];
        const least = Math.min(0.5, (rows() ? PANE_HEIGHT : PANE_MIN) / both);
        resize(props.at, Math.min(Math.max(size / both, least), 1 - least), keep);
      }}
      onReset={evenPanes}
    />
  );
}

export function Workbench(): JSX.Element {
  followBack();
  const close = () => setDialog(null);
  // A delayed save must never dismiss a form opened in the meantime.
  const dismiss = (open: ReturnType<typeof dialog>) => () => setDialog((current) => current === open ? null : current);
  let root!: HTMLDivElement;
  onSettled(() => measureWorkplace(root));
  const covered = () => narrow() && viewerLayer();
  // Only overlays take focus. Remember the reader's opener for its whole
  // lifetime, even when resizing moves it between dock and overlay.
  let lastFocus: HTMLElement | undefined;
  const focusLayer = (selector: string, over: () => boolean, visible = over) => {
    createEffect(over, (open) => {
      if (!open) return;
      const frame = requestAnimationFrame(() => {
        const target = root.querySelector<HTMLElement>(selector);
        if (target && !target.contains(document.activeElement) && !modal()) {
          target.focus({ preventScroll: true });
        }
      });
      return () => cancelAnimationFrame(frame);
    });
    createEffect(visible, (open) => {
      if (!open) return;
      const opener = lastFocus;
      return () => {
        requestAnimationFrame(() => {
          if (!root.isConnected || untrack(visible) || modal()) return;
          const active = document.activeElement ?? document.body;
          if (active !== document.body && !active.closest("[hidden]") && active.getClientRects().length) return;
          if (opener?.isConnected && !opener.closest(".chat:not(.focused)")) opener.focus({ preventScroll: true });
          if (document.activeElement === document.body) {
            const resume = root.querySelector<HTMLElement>(".resume-views");
            const title = root.querySelector<HTMLElement>(".chat.focused .chat-name:enabled");
            (resume ?? title)?.focus({ preventScroll: true });
          }
        });
      };
    });
  };
  focusLayer(":scope > .dock", viewerLayer, createMemo(() => !!viewing()));
  focusLayer(":scope > .panel", panelLayer);
  onSettled(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing || event.defaultPrevented || modal()) return;
      const held = (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey;
      if (!held) return;
      if (event.key.toLowerCase() === "b" && !narrow() &&
          !(event.target as Element)?.closest?.(".term, input, textarea, [contenteditable]")) {
        event.preventDefault();
        return toggleSidebar();
      }
      const session = selected();
      if (event.ctrlKey && event.key === "`") {
        event.preventDefault();
        const tab = viewing();
        const reader = tab && (viewerLayer() || !session || (event.target as Element)?.closest?.(".dock"));
        const source = reader && tab.kind !== "terminal" ? tab.sessionId : session;
        const target = reader && tab.kind === "terminal" ? tab.machineId :
          source ? targetOf(source)?.machineId : hub.machines.length === 1 ? hub.machines[0].id : undefined;
        if (target) showTerminals(target);
        return;
      }
      // Let the second half of Ctrl-J Ctrl-K reach the Vim editor.
      const prefix = (event.target as Element)?.closest<HTMLElement>("[data-ctrl-j]")?.dataset.ctrlJ;
      if (event.code === "KeyK" && prefix && event.timeStamp - Number(prefix) < 750) return;
      // In a terminal, Ctrl with K is the shell's.
      const typed = event.target instanceof Element && event.target.closest(".term, .term-command");
      if (!["k", "f"].includes(event.key.toLowerCase()) || typed) return;
      event.preventDefault();
      if (event.key.toLowerCase() === "f" && !(event.target as Element)?.closest?.(".composer")) {
        const find = document.querySelector<HTMLButtonElement>(".dock:not([hidden]) .dock-view.focused .code-find");
        if (find?.getClientRects().length && !panelOver()) return find.click();
      }
      setDialog({ kind: "search" });
    };
    // Escape belongs to a focused picker or filter before its drawer.
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented || modal() || !panelLayer()) return;
      event.preventDefault();
      showPanel(null);
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("keydown", dismiss);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("keydown", dismiss);
    };
  });
  /** The session the panel is about: the one the user is in, while it exists. */
  const panelFor = () => (panel() ? sessionOf(selected())?.id : undefined);
  return (
    <div ref={root} onFocusIn={(event) => { if (event.target instanceof HTMLElement) lastFocus = event.target; }}
      class={{ workbench: true, typing: writing(), collapsed: sidebarHidden(), below: dockBelow() && !!viewing(),
        "panel-over": panelOver(), "review-focus": focusedViewer() }}
      data-pane={pane()}
      style={{
        "--list": `${listWidth()}px`,
        "--dock": `${sideWidths().dock}px`,
        "--lower": `${sideWidths().lower}px`,
        "--panel": `${panelFor() ? sideWidths().panel : 0}px`,
      }}
    >
      <Sidebar covered={covered()} />
      <Show when={!narrow()}><WorkspaceBar /></Show>
      <div inert={panelLayer() || viewerLayer()} class={{ panes: true, split: shown().length > 1, stacked: rows() }}>
        <For each={shown()}>
          {(session, at) => (
            <>
              <Show when={at() > 0}>
                <PaneLine at={at() - 1} />
              </Show>
              <Chat session={session} share={shares()[at()] ?? 1} />
            </>
          )}
        </For>
      </div>
      <Show when={opened().length}>
        <Viewer covered={panelLayer()} />
      </Show>
      <Show when={panelOver()}>
        <button type="button" tabindex="-1" class="panel-curtain" aria-label={t.common.close} onClick={() => showPanel(null)} />
      </Show>
      {/* The thread view owns the explorer. Wait for that identity when both open in the same frame. */}
      <Show when={panelFor()} keyed>
        {(sessionId) => (
          <Show when={content.views[sessionId] && sessionOf(sessionId)?.run_id} keyed>
            {(_run) => <Panel sessionId={sessionId} covered={covered()} />}
          </Show>
        )}
      </Show>
      <Switch>
        <Match when={dialog()?.kind === "usage"}>
          <UsageDialog onClose={close} />
        </Match>
        <Match when={dialog()?.kind === "context" && dialog()} keyed>
          {(open) => open.kind === "context" &&
            <ContextDialog thread={open.thread} reading={open.reading} onClose={dismiss(open)} />}
        </Match>
        <Match when={dialog()?.kind === "recovery"}>
          <RecoveryDialog onClose={close} />
        </Match>
        <Match when={dialog()?.kind === "settings" && dialog()} keyed>
          {(open) => open.kind === "settings" && <SettingsDialog machineId={open.machineId} onClose={dismiss(open)} />}
        </Match>
        <Match when={dialog()?.kind === "local" && dialog()} keyed>
          {(open) => open.kind === "local" && <CliSessions preset={open.preset} project={open.project} onClose={dismiss(open)} />}
        </Match>
        <Match when={dialog()?.kind === "search"}>
          <Search onClose={close} />
        </Match>
        <Match when={dialog()?.kind === "project" && dialog()} keyed>
          {(open) => open.kind === "project" &&
            <ProjectDialog machineId={open.machineId} project={open.project} copyId={open.copyId} onClose={dismiss(open)} />}
        </Match>
        <Match when={dialog()?.kind === "session" && dialog()} keyed>
          {(open) => open.kind === "session" &&
            <SessionDialog thread={open.thread} model={open.model} project={open.project} preset={open.preset} onClose={dismiss(open)} />}
        </Match>
      </Switch>
      <Show when={hubError()}>
        <button type="button" class="hub-error" onClick={() => setHubError("")}>
          {hubError().startsWith("stop running") ? t.side.busy : hubError().includes("changed") ? t.side.changed : hubError()}
          <span> ×</span>
        </button>
      </Show>
      <Show when={asking()} keyed>
        {(ask) => <Confirm text={ask.text} action={ask.action} onSettle={ask.settle} />}
      </Show>
      <Show when={floating()} keyed>
        {(shown) => <Zoom zoomed={shown} floating onClose={() => setFloating(null)} />}
      </Show>
      <SaveStatus />
      <Show when={zoomed()} keyed>
        {(shown) => <Zoom zoomed={shown} onClose={() => setZoomed(null)} />}
      </Show>
    </div>
  );
}
