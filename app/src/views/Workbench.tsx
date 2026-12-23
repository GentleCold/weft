// The main screen: sessions on the left, beside them the ones that are open,
// side by side, then the files and diffs the viewer has open, and, when
// asked for, the panel about the machine of the session the user is in. A
// narrow window shows one of them at a time.

import { createEffect, createMemo, Errored, For, lazy, Loading, Match, onSettled, Show, Switch, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { followStashes } from "../state/stashSync";
import { createInbox } from "../state/inbox";
import { followBack } from "../state/back";
import { followDraftMarks, hub, hubError, setHubError, targetOf, sessionOf } from "../state/hub";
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
  directoryWidth,
  listWidth,
  panelOver,
  showPanel,
  opened,
  focusedViewer,
  findArea,
  pane,
  panel,
  selected,
  paneFrame,
  resizePane,
  setDialog,
  setZoomed,
  shown,
  sideWidths,
  sidebarHidden,
  toggleSidebar,
  narrow,
  viewing,
  zoomed,
} from "../state/ui";
import { paneMotion } from "../lib/motion";
import { t } from "../strings";
import { Inbox } from "./Inbox";
import { Chat } from "./Chat";
import { ContextDialog } from "./Context";
import { CliSessions } from "./CliSessions";
import { Panel } from "./Panel";
import { ProjectDialog } from "./ProjectDialog";
import { Search } from "./Search";
import { FreshSession, SessionDialog } from "./SessionDialog";
import { SettingsDialog } from "./SettingsDialog";
import { Sidebar } from "./Sidebar";
import { Confirm, DragLine } from "./ui";
import { TerminalDialog } from "./Terminal";
import { UsageDialog } from "./Usage";
import { RecoveryDialog } from "./RecoveryDialog";
import { WorkspaceBar } from "./WorkspaceBar";
import { findInReader, Viewer } from "./Viewer";
import { SaveStatus } from "./Download";
import { Zoom } from "./Zoom";

const Loom = lazy(() => import("./Loom"), { export: "Loom" });

function PaneLine(props: { cut: number }): JSX.Element {
  const rect = () => paneFrame().lines.get(props.cut)!;
  const axis = () => rect().horizontal ? "top" : "left";
  return (
    <DragLine
      title={t.chat.resizePane}
      horizontal={rect().horizontal}
      style={{ left: rect().x + "px", top: rect().y + "px", width: rect().w + "px", height: rect().h + "px" }}
      edge={(line) => line.getBoundingClientRect()[axis()]}
      onMove={(line, position, keep) => {
        const start = line.parentElement!.getBoundingClientRect()[axis()];
        resizePane(props.cut, position - start, keep);
      }}
      onReset={() => resizePane(props.cut, null, true)}
    />
  );
}

export function Workbench(): JSX.Element {
  followBack();
  followStashes();
  followDraftMarks();
  const inbox = createInbox();
  const close = () => setDialog(null);
  // A delayed save must never dismiss a form opened in the meantime.
  const dismiss = (open: ReturnType<typeof dialog>) => () => setDialog((current) => current === open ? null : current);
  let root!: HTMLDivElement;
  onSettled(() => measureWorkplace(root));
  const move = paneMotion(":scope > .panes > .chat, :scope > .dock, :scope > .panel");
  createEffect(() => [
    pane(), paneFrame(), listWidth(), panel(), panelOver(), dockBelow(),
    !!viewing(), focusedViewer(), sideWidths().dock, sideWidths().lower, sideWidths().panel,
  ], () => move(root));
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
            const title = root.querySelector<HTMLElement>(".chat.focused .chat-name:enabled, .workspace-bar .chat-name:enabled");
            (resume ?? title)?.focus({ preventScroll: true });
          }
        });
      };
    });
  };
  focusLayer(":scope > .dock", viewerLayer, createMemo(() => !!viewing()));
  focusLayer(":scope > .panel", panelLayer);
  onSettled(() => {
    let cancelFind: (() => void) | undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing || event.defaultPrevented) return;
      if (modal()) {
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") {
          event.preventDefault();
          if (dialog()?.kind === "search") root.querySelector<HTMLInputElement>(".search input")?.select();
        }
        return;
      }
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
      if (event.key.toLowerCase() !== "f") return;
      const area = narrow() ? (covered() ? "viewer" : pane()) : findArea();
      if (event.target instanceof Element && event.target.closest(".term")) return;
      event.preventDefault();
      const focusFilter = (selector: string) => {
        const field = root.querySelector<HTMLInputElement>(selector);
        field?.focus();
        field?.select();
        return !!field;
      };
      if (event.target instanceof HTMLInputElement && event.target.classList.contains("pending-find")) {
        event.target.select();
        return;
      }
      cancelFind?.();
      // On desktop an expanded reader covers the chats, but the directory
      // and a docked panel can still be used beside it.
      if (area === "list") {
        if (!focusFilter(".archive-filter input")) setDialog({ kind: "search" });
        return;
      }
      if (panelLayer() || (area === "panel" && panel())) {
        if (!focusFilter(".panel input[type=search]") && session) {
          setDialog({ kind: "search", sessionId: session });
        }
        return;
      }
      if (viewerLayer() || (area === "viewer" && viewing())) {
        const reader = root.querySelector<HTMLElement>(".dock-view.focused:not([hidden])");
        if (reader && viewing()?.kind !== "terminal") cancelFind = findInReader(reader);
        return;
      }
      setDialog({ kind: "search", sessionId: session ?? undefined });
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
      cancelFind?.();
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
        "--directory": `${directoryWidth()}px`,
        "--list": `${listWidth()}px`,
        "--dock": `${sideWidths().dock}px`,
        "--lower": `${sideWidths().lower}px`,
        "--panel": `${panelFor() ? sideWidths().panel : 0}px`,
      }}
    >
      <Sidebar covered={inbox.active() ? narrow() : covered()} />
      <Show when={!narrow()}><WorkspaceBar /></Show>
      <div inert={panelLayer() || viewerLayer()} class={{ panes: true, split: shown().length > 1 }}>
        <For each={shown()}>
          {(session, at) => <Chat session={session} box={[...paneFrame().boxes.values()][at()]} />}
        </For>
        <For each={[...paneFrame().lines.keys()]}>{(cut) => <PaneLine cut={cut} />}</For>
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
        <Match when={dialog()?.kind === "terminal" && dialog()} keyed>
          {(open) => open.kind === "terminal" && <TerminalDialog machineId={open.machineId} onClose={dismiss(open)} />}
        </Match>
        <Match when={inbox.active()}>
          <Inbox inbox={inbox} />
        </Match>
        <Match when={dialog()?.kind === "loom"}>
          <Errored fallback={<button class="loom-wait" type="button" onClick={close}>{t.loom.loadFailed}</button>}>
            <Loading fallback={<button class="loom-wait" type="button" onClick={close}>{t.loom.load}</button>}>
              <Loom onClose={close} />
            </Loading>
          </Errored>
        </Match>
        <Match when={dialog()?.kind === "usage"}>
          <UsageDialog onClose={close} />
        </Match>
        <Match when={dialog()?.kind === "context" && dialog()} keyed>
          {(open) => open.kind === "context" &&
            <ContextDialog thread={open.thread} reading={open.reading} usage={open.usage} onClose={dismiss(open)} />}
        </Match>
        <Match when={dialog()?.kind === "recovery"}>
          <RecoveryDialog onClose={close} />
        </Match>
        <Match when={dialog()?.kind === "settings" && dialog()} keyed>
          {(open) => open.kind === "settings" && <SettingsDialog machineId={open.machineId} onClose={dismiss(open)} />}
        </Match>
        <Match when={dialog()?.kind === "local" && dialog()} keyed>
          {(open) => open.kind === "local" && <CliSessions choice={open.choice} preset={open.preset} project={open.project} onClose={dismiss(open)} />}
        </Match>
        <Match when={dialog()?.kind === "search" && dialog()} keyed>
          {(open) => open.kind === "search" && <Search sessionId={open.sessionId} onClose={close} />}
        </Match>
        <Match when={dialog()?.kind === "project" && dialog()} keyed>
          {(open) => open.kind === "project" &&
            <ProjectDialog machineId={open.machineId} project={open.project} copyId={open.copyId} onClose={dismiss(open)} />}
        </Match>
        <Match when={dialog()?.kind === "fresh" && dialog()} keyed>
          {(open) => open.kind === "fresh" && <FreshSession thread={open.thread} onClose={dismiss(open)} />}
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
      <SaveStatus />
      <Show when={zoomed()} keyed>
        {(shown) => <Zoom zoomed={shown} onClose={() => setZoomed(null)} />}
      </Show>
    </div>
  );
}
