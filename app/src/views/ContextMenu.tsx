import { createSignal, onSettled, Show } from "solid-js";

import { readText, readTransfer, writeText } from "../lib/clipboard";
import { phone, touch } from "../lib/device";
import { t } from "../strings";
import { excerptBlock } from "./ExcerptTools";
import { MenuList, type MenuItem } from "./ui";

type Menu = { x: number; y: number; items: MenuItem[]; restore: () => void };
const [menu, show] = createSignal<Menu>();
const [error, report] = createSignal(false);

export function popup(event: MouseEvent, items: MenuItem[], restore = () => {}) {
  event.preventDefault();
  event.stopPropagation();
  const x = Math.max(6, Math.min(innerWidth - 182, event.clientX));
  const y = Math.max(6, Math.min(innerHeight - 6, event.clientY));
  show({ x, y, items, restore });
}

function actions(event: MouseEvent) {
  if (event.defaultPrevented || !(event.target instanceof Element)) return;
  const target = event.target;
  const field = target.closest<HTMLElement>("input, textarea, [contenteditable=true]");
  // Focusing our menu ends the WebView's drag handles on a long press.
  if ((field || target.closest(".cm-editor")) &&
      (phone || touch || ("pointerType" in event && event.pointerType === "touch"))) {
    show(undefined);
    return;
  }
  event.preventDefault();
  const input = field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement ? field : undefined;
  if (input?.disabled || input && input.selectionStart === null) return;
  const block = field ?? target.closest<HTMLElement>(".md, .item, pre, .viewer-code, .dialog-body, .chat-list");
  const selection = window.getSelection();
  const range = selection?.rangeCount && block?.contains(selection.anchorNode) ? selection.getRangeAt(0).cloneRange() : null;
  const start = input?.selectionStart ?? 0;
  const end = input?.selectionEnd ?? 0;
  const text = input ? input.value.slice(start, end) : range?.toString();
  if (!field && range && text?.trim() && text.length <= 262144 && excerptBlock(range)) {
    show(undefined);
    return;
  }
  const restore = () => {
    if (!target.isConnected) return;
    field?.focus({ preventScroll: true });
    if (input) input.setSelectionRange(start, end);
    else if (range && selection) {
      selection.removeAllRanges();
      selection.addRange(range);
    }
  };
  const items: MenuItem[] = [];
  const c = t.menu;
  const editable = field && !input?.readOnly;
  // CodeMirror owns rich attachment selections and clipboard markers.
  if (text && !(input instanceof HTMLInputElement && input.type === "password")) {
    items.push({ icon: "copy", label: t.item.copy, onSelect: () => {
      if (!document.execCommand("copy")) void writeText(text).catch(() => report(true));
    } });
    if (editable) items.push({ label: c.cut, onSelect: () => { if (!document.execCommand("cut")) report(true); } });
  }
  const link = target.closest<HTMLElement>("a[href], .cm-web");
  const url = link?.dataset.url ?? link?.getAttribute("href");
  if (url && /^https?:\/\//i.test(url)) items.push({ icon: "copy", label: c.link,
    onSelect: () => void writeText(url).catch(() => report(true)) });
  if (editable) items.push({ icon: "paste", label: c.paste, onSelect: async () => {
    try {
      // Prefer a real paste event for WebViews which allow the command.
      if (!field.contains(document.activeElement)) return;
      if (document.execCommand("paste")) return;
      const data = input ? null : await readTransfer();
      const value = data ? data.getData("text/plain") : await readText();
      if (!field.isConnected || !field.contains(document.activeElement)) return;
      if (data && !field.dispatchEvent(new ClipboardEvent("paste", {
        bubbles: true, cancelable: true, clipboardData: data,
      }))) return;
      if (value && !document.execCommand("insertText", false, value)) report(true);
    } catch { report(true); }
  } });
  if (field) items.push({ label: c.all, onSelect: () => {
    if (input) input.select();
    else document.execCommand("selectAll");
  } });
  if (items.length) popup(event, items, restore);
}

export function ContextMenu() {
  let anchor!: HTMLDivElement;
  onSettled(() => {
    const close = () => show(undefined);
    // Allow Workbench to route find first, including inside a file.
    const find = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") event.preventDefault();
    };
    document.addEventListener("keydown", find);
    window.addEventListener("contextmenu", actions);
    window.addEventListener("blur", close);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("keydown", find);
      window.removeEventListener("contextmenu", actions);
      window.removeEventListener("blur", close);
      window.removeEventListener("resize", close);
    };
  });
  return <>
    <Show when={menu()} keyed>{(open) =>
      <div ref={anchor} class="pointer-menu" style={{ left: open.x + "px", top: open.y + "px" }}>
        <MenuList within={() => anchor} items={open.items} onDismiss={open.restore} onClose={() => show(undefined)} />
      </div>}
    </Show>
    <Show when={error()}><button class="hub-error" role="alert" onClick={() => report(false)}>{t.menu.failed} ×</button></Show>
  </>;
}
