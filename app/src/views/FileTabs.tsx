// One visible strip for documents, Git reviews and shells. The readers
// themselves keep their identity while the strip is reordered.
import { createEffect, For, onSettled, Show } from "solid-js";

import { byId } from "../lib/list";
import { baseName, uploadId } from "../lib/paths";
import type { ReviewRange } from "../proto";
import type { FileLayout, fileLayout } from "../state/fileLayout";
import { hub, sessionOf } from "../state/hub";
import { content } from "../state/sessions";
import {
  closeView, currentPatch, dismissReview, dismissViews, hasReview, historySize, jumpBack, jumpForward, moveView,
  narrow, opened, showView, viewing, type Viewing,
} from "../state/ui";
import { t } from "../strings";
import { FileIcon } from "./fileicon";
import { Icon, Menu, type MenuItem } from "./ui";

type Layout = ReturnType<typeof fileLayout>;

// The subtitle clips from the left. Keep the base visible even for a shared head.
const comparison = (range: ReviewRange) => range.head.slice(0, 8) + " ← " + range.base.slice(0, 8);

/** Keep identically named files distinguishable, including historical revisions. */
export function nameOf(one: Viewing): { name: string; full: string } {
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
  if (one.kind === "diff") return { name: baseName(one.title), full: one.title };
  const file = currentPatch(one).path();
  const title = one.range ? one.title + " · " + comparison(one.range) : one.title;
  return { name: file ? baseName(file) : one.title, full: file ? file + " · " + title : title };
}

function directory(one: Viewing): string {
  if (one.kind === "terminal") return one.cwd;
  if (one.kind === "file" && one.name && uploadId(one.path)) return t.panel.tabs.files;
  const path = one.kind === "file" ? one.path : one.kind === "diff" ? one.title : currentPatch(one).path();
  const range = one.kind === "git" && one.range;
  const revision = range ? comparison(range) : one.kind === "git" ? one.commit?.slice(0, 8) ?? t.git.current : "";
  if (!path) return revision;
  const cwd = sessionOf(one.sessionId)?.cwd;
  const folder = path.slice(0, Math.max(0, path.length - baseName(path).length)).replace(/[\\/]+$/, "");
  const relative = cwd && folder.startsWith(cwd) && /^[\\/]/.test(folder.slice(cwd.length))
    ? folder.slice(cwd.length + 1) : folder === cwd ? baseName(cwd) : folder;
  const parts = range ? [relative, revision] : [revision, relative];
  return parts.filter(Boolean).join(" · ");
}

function ViewName(props: { tab: Viewing }) {
  const one = () => props.tab;
  const path = () => {
    const tab = one();
    if (tab.kind === "git") return currentPatch(tab).path();
    return tab.kind === "file" ? tab.name ?? tab.path : nameOf(tab).name;
  };
  return <>
    <Show when={one().kind === "terminal"} fallback={
      <Show when={path()} fallback={<Icon name="branch" />}>{(file) => <FileIcon path={file()} />}</Show>
    }>
      <Icon name="terminal" />
    </Show>
    <span class="view-label">
      <span class="tab-title">{nameOf(one()).name}</span>
      <Show when={directory(one())}>{(folder) => <small><bdi>{folder()}</bdi></small>}</Show>
    </span>
    <Show when={hasReview(one())}>
      <span class="dock-draft" role="img" title={t.review.unsent} aria-label={t.review.unsent}>
        <Icon name="edit" />
      </span>
    </Show>
    <Show when={one().kind === "diff" || one().kind === "git"}>
      <span class="dock-kind">±</span>
    </Show>
  </>;
}

const modes = { single: "tabs", columns: "columns", rows: "rows", grid: "tiles" } as const;

export function FileArrangement(props: { layout: Layout }) {
  const items = (): MenuItem[] => {
    const choices: MenuItem[] = [];
    const tab = viewing();
    if (narrow() && tab?.kind !== "terminal" && (historySize().back || historySize().forward)) {
      choices.push({ label: t.git.back, icon: "back", disabled: !historySize().back, onSelect: jumpBack },
        { label: t.git.forward, icon: "forward", disabled: !historySize().forward, onSelect: jumpForward });
    }
    if (!tab || opened().length < 2) return choices;
    for (const mode of Object.keys(modes) as FileLayout[]) {
      if (mode === "grid" && opened().length < 3 || !props.layout.possible(mode)) continue;
      choices.push({
        label: mode === "single" || mode === "grid" ? t.viewer[mode] : t.chat[mode],
        icon: props.layout.wanted() === mode ? "check" : modes[mode],
        onSelect: () => props.layout.choose(mode),
      });
    }
    if (narrow()) {
      const at = opened().indexOf(tab);
      choices.push({ label: t.viewer.shiftLeft, icon: "back", disabled: !at, onSelect: () => moveView(tab, at - 1) },
        { label: t.viewer.shiftRight, icon: "forward", disabled: at === opened().length - 1,
          onSelect: () => moveView(tab, at + 1) });
    }
    choices.push({ label: t.viewer.closeAll, icon: "close", onSelect: () => void dismissViews() });
    return choices;
  };
  return <Menu icon={props.layout.mode() === "single" ? "tiles" : modes[props.layout.mode()]}
    label={t.viewer.arrange} items={items()} />;
}

export function FileTabs(props: { layout: Layout }) {
  let strip!: HTMLDivElement;
  let dragging: Viewing | undefined;
  const focusSelected = () => {
    requestAnimationFrame(() => {
      const active = document.activeElement;
      if (!strip.isConnected || (active !== document.body && !strip.contains(active))) return;
      strip.querySelector<HTMLElement>('[aria-selected="true"]')?.focus();
    });
  };
  const close = (tab: Viewing) => {
    const fromStrip = strip.contains(document.activeElement);
    void dismissReview(tab, () => {
      closeView(tab);
      if (fromStrip) focusSelected();
    });
  };
  const reveal = () => {
    const tab = strip.querySelector<HTMLElement>(".file-tab.selected");
    if (!tab) return;
    const left = tab.offsetLeft - strip.scrollLeft;
    const right = left + tab.offsetWidth - strip.clientWidth;
    if (left < 0) strip.scrollLeft += left;
    else if (right > 0) strip.scrollLeft += right;
  };
  onSettled(() => {
    const watch = new ResizeObserver(reveal);
    watch.observe(strip);
    return () => watch.disconnect();
  });
  createEffect(() => {
    const current = viewing();
    return [current, opened(), current?.kind === "git" && currentPatch(current).path()];
  }, () => {
    const frame = requestAnimationFrame(reveal);
    return () => cancelAnimationFrame(frame);
  });
  const key = (event: KeyboardEvent, tab: Viewing) => {
    if (event.isComposing || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const at = opened().indexOf(tab);
    const last = opened().length - 1;
    if (event.key === "Delete") {
      event.preventDefault();
      return close(tab);
    }
    const next = event.key === "ArrowLeft" ? at - 1 : event.key === "ArrowRight" ? at + 1 :
      event.key === "Home" ? 0 : event.key === "End" ? last : undefined;
    if (next === undefined) return;
    event.preventDefault();
    if (event.altKey) moveView(tab, next);
    else showView(opened()[next < 0 ? last : next > last ? 0 : next]);
    focusSelected();
  };
  const finish = () => {
    dragging = undefined;
    strip.querySelectorAll(".drop-target").forEach((node) => node.classList.remove("drop-target"));
  };
  return (
    <div class="file-tabs" ref={strip} role="tablist" aria-label={t.viewer.tabs}
      onWheel={(event) => {
        if (event.ctrlKey || event.deltaX || !event.deltaY || strip.scrollWidth <= strip.clientWidth) return;
        event.preventDefault();
        strip.scrollLeft += event.deltaY * (event.deltaMode === 1 ? 16 : 1);
      }}>
      <For each={opened()}>{(tab, at) => {
        const selected = () => viewing() === tab;
        const title = () => [
          nameOf(tab).name, tab.kind === "diff" || tab.kind === "git" ? t.review.diff : "", directory(tab),
          hasReview(tab) ? t.review.unsent : "",
        ].filter(Boolean).join(" · ");
        return (
          <div class={{ "file-tab": true, selected: selected() }} role="presentation"
            data-slot={props.layout.slot(tab)}
            onAuxClick={(event) => { if (event.button === 1) close(tab); }}
            onDragOver={(event) => {
              if (!dragging || tab === dragging) return;
              event.preventDefault();
              event.currentTarget.classList.add("drop-target");
            }}
            onDragLeave={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null))
                event.currentTarget.classList.remove("drop-target");
            }}
            onDrop={(event) => {
              if (!dragging) return;
              event.preventDefault();
              moveView(dragging, at());
              finish();
            }}>
            <button type="button" role="tab" aria-selected={selected() ? "true" : "false"}
              aria-label={title()} aria-controls={"reader-" + at()} tabindex={selected() ? 0 : -1}
              title={nameOf(tab).full + "\n" + t.viewer.tabHint} draggable={opened().length > 1 ? "true" : "false"}
              onClick={() => showView(tab)} onKeyDown={(event) => key(event, tab)}
              onDragStart={(event) => {
                if (!event.dataTransfer) return;
                dragging = tab;
                event.dataTransfer.setData("application/x-weft-tab", String(at()));
                event.dataTransfer.effectAllowed = "move";
              }}
              onDragEnd={finish}>
              <ViewName tab={tab} />
            </button>
            <button type="button" class="tab-close" aria-label={t.viewer.closeOne(title())}
              tabindex={selected() ? 0 : -1} onClick={() => close(tab)}><Icon name="close" /></button>
          </div>
        );
      }}</For>
    </div>
  );
}
