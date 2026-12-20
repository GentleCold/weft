import { defaultKeymap, history, historyKeymap, invertedEffects, selectAll } from "@codemirror/commands";
import { deleteMarkupBackward, insertNewlineContinueMarkupCommand } from "@codemirror/lang-markdown";
import { syntaxTree } from "@codemirror/language";
import { Compartment, EditorState, Prec, type Range, StateEffect, StateField, Transaction } from "@codemirror/state";
import {
  Decoration,
  drawSelection,
  WidgetType,
  type DecorationSet,
  EditorView,
  keymap,
  placeholder,
  ViewPlugin,
  type ViewUpdate,
} from "@codemirror/view";

import { t } from "../strings";
import { draftFence, editorMarkdown, leaveFence, pairFence } from "./editorMarkdown";
import { mentionAt } from "./mention";
import { listIndent } from "./listEditing";
import { fileSvg, fileType } from "./filetypes";
import { iconSvg } from "./icons";
import { HEADING, INLINE, inlineMark, isCodeBlock, listLayout, markerSpace, taskClass } from "./source";
import { openExternal, webAddress, webLinks } from "./web";
import { phone, touch } from "./device";

export interface EditorOptions {
  text: string;
  placeholder: string;
  /** The text changed under the user's hands. */
  onChange: (text: string) => void;
  onFence: (inside: boolean) => void;
  onMention?: (part?: string) => void;
  onFocus?: (focused: boolean) => void;
  onSubmit: () => void;
  onFiles?: (files: FileList) => void;
  /** A key before the editor acts on it; true when it was taken. */
  onKey?: (event: KeyboardEvent) => boolean;
  browse?: (delta: number, empty: boolean) => boolean;
  clipboard?: {
    copy: (data: DataTransfer, text: string, linewise: boolean) => boolean;
    paste: (data: DataTransfer) => { text: string; linewise: boolean } | undefined;
    removed: (before: string, after: string) => ((text: string) => void) | undefined;
  };
}

export interface Editor {
  readonly input: HTMLElement;
  text(): string;
  insert(text: string, at?: "end"): void;
  complete(part: string, value: string): void;
  setFiles(files: InlineFile[]): void;
  /** Replaces the text, as when another device typed; the caret goes to
   *  the end. Not reported to `onChange`. */
  setText(text: string): void;
  setPlaceholder(text: string): void;
  leaveFence(): void;
  focus(): void;
  destroy(): void;
}

const marks = new Map<string, Decoration>();
const mark = (name: string) => {
  let made = marks.get(name);
  if (!made) marks.set(name, (made = Decoration.mark({ class: name })));
  return made;
};
const lines = new Map<string, Decoration>();
const line = (name: string) => {
  let made = lines.get(name);
  if (!made) lines.set(name, (made = Decoration.line({ class: name })));
  return made;
};

/** Only the link at the caret gets an action. Normal taps inside its text
 * place the caret, and copying a selection preserves the original URL. */
class OpenLink extends WidgetType {
  constructor(readonly href: string) { super(); }
  eq(other: OpenLink) { return this.href === other.href; }
  toDOM(): HTMLElement {
    const button = document.createElement("button");
    button.className = "draft-link";
    button.type = "button";
    button.title = this.href;
    button.setAttribute("aria-label", t.common.openLink);
    button.innerHTML = iconSvg("external");
    button.onpointerdown = (event) => event.preventDefault();
    button.onclick = () => openExternal(this.href);
    return button;
  }
}

function decorate(view: EditorView): DecorationSet {
  const { doc } = view.state;
  const found: Range<Decoration>[] = [];
  const { from: first, to: last } = view.viewport;
  const links = new Map<number, string>();
  const quotes = new Set<number>();
  const layoutFor = listLayout();
  const items = new Map<number, { end: number; lead: string }>();
  const editing = (from: number, to: number) =>
    view.state.selection.ranges.some((range) => range.empty && range.head >= from && range.head < to);
  const after = (to: number) => to + markerSpace(doc.sliceString(to, to + 1));
  const eachLine = (from: number, to: number, add: (start: number, first: boolean, last: boolean) => void) => {
    for (let at = Math.max(first, from); at <= Math.min(last, to); ) {
      const here = doc.lineAt(at);
      add(here.from, here.from <= from, here.to >= to);
      at = here.to + 1;
    }
  };
  syntaxTree(view.state).iterate({
    from: first,
    to: last,
    enter(node) {
      const { name, from, to } = node;
      if (name === "HeaderMark" && node.node.parent?.name.startsWith("ATXHeading")) {
        const end = to + (doc.sliceString(to, to + 1) === " " ? 1 : 0);
        if (!view.state.selection.ranges.some((range) => range.head >= from && range.head <= end)) {
          found.push(Decoration.replace({}).range(from, end));
          return;
        }
      }
      if (name === "QuoteMark") {
        const end = after(to);
        if (editing(from, end)) {
          found.push(line("cm-edit-quote").range(doc.lineAt(from).from), mark("cm-mark").range(from, to));
        } else found.push(Decoration.replace({}).range(from, end));
        return;
      }
      if (name === "TaskMarker") {
        const item = items.get(doc.lineAt(from).from);
        if (item) {
          item.end = to;
          found.push(mark(taskClass(doc.sliceString(from, to))).range(from, to));
        }
        return;
      }
      if (inlineMark(name, node.node.parent?.name) && !editing(from, to)) {
        found.push(Decoration.replace({}).range(from, to));
        return;
      }
      if (name === "URL") {
        const raw = doc.sliceString(from, to);
        const enclosed = raw.startsWith("<") && raw.endsWith(">");
        const url = enclosed ? raw.slice(1, -1) : raw;
        if (webAddress(url)) links.set(from + Number(enclosed), url);
      }
      const inline = INLINE[name];
      if (inline && to > from) found.push(mark(inline).range(from, to));
      const heading = HEADING.exec(name);
      if (heading) found.push(line(`cm-h cm-h${heading[1]}`).range(doc.lineAt(from).from));
      else if (name === "Blockquote") eachLine(from, to, (start) => {
        found.push(line(quotes.has(start) ? "cm-nested-quote" : "cm-quote").range(start));
        quotes.add(start);
      });
      else if (isCodeBlock(name)) {
        eachLine(from, to, (start, first, last) =>
          found.push(line(`cm-fence${first ? " cm-fence-first" : ""}${last ? " cm-fence-last" : ""}`).range(start)),
        );
      } else if (name === "ListMark" && to > from) {
        const start = doc.lineAt(from).from;
        const layout = layoutFor(doc.sliceString(start, from), node.node);
        const task = layout.task;
        // Keep every source character editable, including the task box itself.
        if (task && editing(from, task.to)) {
          found.push(mark("cm-mark").range(from, to));
          return;
        }
        if (layout.name === "cm-task-prefix") found.push(Decoration.replace({}).range(from, after(to)));
        else found.push(mark(layout.name).range(from, to));
        // Chromium can append IME preedit text to the preceding space.
        // Keep that space in the body, outside the fixed-width marker.
        items.set(start, { end: to, lead: layout.lead });
      }
    },
  });
  for (const [start, { end, lead }] of items) {
    found.push(mark("cm-lead").range(start, end));
    found.push(Decoration.line({ class: "cm-item", attributes: { style: `--lead: ${lead}` } }).range(start));
  }
  for (const { from, to } of view.visibleRanges) {
    const start = doc.lineAt(from).from;
    for (const link of webLinks(doc.sliceString(start, doc.lineAt(to).to))) {
      if (start + link.from < from && from !== start) continue;
      // Markdown knows the exact end of a link, even inside emphasis.
      // Fall back to plain URLs in code and as-yet unparsed input.
      const begin = start + link.from;
      if (!links.has(begin)) links.set(begin, link.href);
    }
  }
  for (const [begin, href] of links) {
    const end = begin + href.length;
    const attrs = { "data-url": href, title: t.common.followLink };
    found.push(Decoration.mark({ class: "cm-web", attributes: attrs }).range(begin, end));
    const cursor = view.state.selection.main;
    if (cursor.empty && cursor.head >= begin && cursor.head <= end) {
      found.push(Decoration.widget({ widget: new OpenLink(href), side: 1 }).range(end));
    }
  }
  return Decoration.set(found, true);
}

const preview = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = decorate(view);
    }
    update(update: ViewUpdate) {
      if (update.docChanged || update.selectionSet || update.viewportChanged || syntaxTree(update.startState) !== syntaxTree(update.state)) {
        this.decorations = decorate(update.view);
      }
    }
  },
  { decorations: (plugin) => plugin.decorations },
);

export interface InlineFile {
  archived?: boolean;
  marker: string;
  at?: number;
  key?: number;
  path?: string;
  name: string;
  image: string | null;
  status: string;
  failed: boolean;
  remove: string;
  open: ((event: MouseEvent) => void) | null;
}

// On an insertion immediately before a replacement CodeMirror can call
// toDOM again without offering updateDOM. The attachment descriptor lives
// across text edits, so keep its decoded thumbnail for that whole lifetime.
const thumbnails = new WeakMap<InlineFile, HTMLElement>();

class FileWidget extends WidgetType {
  constructor(readonly file: InlineFile, readonly selected: boolean, readonly unique: boolean) { super(); }
  eq(other: FileWidget): boolean {
    if (this.file.image) {
      return this.unique === other.unique && this.file === other.file && this.selected === other.selected;
    }
    return this.selected === other.selected && this.file.marker === other.file.marker &&
      this.file.status === other.file.status && this.file.image === other.file.image &&
      this.file.key === other.file.key && this.file.path === other.file.path &&
      this.file.archived === other.file.archived && this.file.failed === other.file.failed && this.file.name === other.file.name;
  }
  // Progress and selection change independently of the image bytes.
  // Keep the decoded image and the editor's DOM position intact.
  updateDOM(root: HTMLElement, _view: EditorView, previous: this): boolean {
    if (previous.file.marker !== this.file.marker || !this.file.image ||
        previous.file.image !== this.file.image) return false;
    if (previous.unique) thumbnails.delete(previous.file);
    if (this.unique) thumbnails.set(this.file, root);
    const open = root.firstElementChild as HTMLButtonElement;
    const image = open.firstElementChild as HTMLImageElement;
    root.classList.toggle("selected", this.selected);
    root.classList.toggle("failed", this.file.failed);
    open.title = this.file.status || this.file.name;
    open.onclick = this.file.open;
    image.alt = this.file.name;
    const status = this.file.status ? " · " + this.file.status : "";
    if (image.nextSibling) image.nextSibling.textContent = status;
    else if (status) open.append(status);
    return true;
  }
  toDOM(view: EditorView): HTMLElement {
    const cached = this.unique && this.file.image && thumbnails.get(this.file);
    if (cached) {
      cached.classList.toggle("selected", this.selected);
      return cached;
    }
    const root = document.createElement("span");
    root.className = `inline-upload${this.file.failed ? " failed" : ""}`;
    root.classList.toggle("selected", this.selected);
    root.classList.toggle("archived", !!this.file.archived);
    root.classList.toggle("inline-reference", this.file.marker.startsWith("@{"));
    const open = document.createElement(this.file.open ? "button" : "span");
    if (open instanceof HTMLButtonElement) {
      open.type = "button";
      open.tabIndex = -1;
      open.onclick = this.file.open;
    } else open.innerHTML = iconSvg("machine");
    open.title = this.file.status || this.file.name;
    if (this.file.image) {
      const image = document.createElement("img");
      image.src = this.file.image;
      image.alt = this.file.name;
      image.draggable = false;
      open.append(image);
    } else {
      if (!this.file.marker.startsWith("@{")) open.innerHTML = fileSvg(fileType(this.file.name));
      open.append(this.file.name);
    }
    if (this.file.status) open.append(` · ${this.file.status}`);
    const remove = document.createElement("button");
    remove.type = "button";
    remove.tabIndex = -1;
    remove.setAttribute("aria-label", this.file.remove);
    remove.textContent = "×";
    const length = this.file.marker.length;
    remove.onclick = () => {
      const from = view.posAtDOM(root);
      view.dispatch({ changes: { from, to: from + length }, userEvent: "delete" });
      view.focus();
    };
    root.append(open, remove);
    if (this.unique && this.file.image) thumbnails.set(this.file, root);
    return root;
  }
}

const restoreFiles = StateEffect.define<(text: string) => void>();
const filesChanged = StateEffect.define<InlineFile[]>();
const inlineFiles = StateField.define<{ files: InlineFile[]; ranges: DecorationSet }>({
  create: () => ({ files: [], ranges: Decoration.none }),
  update(previous, transaction) {
    const effect = transaction.effects.find((event) => event.is(filesChanged));
    if (!transaction.docChanged && !effect && (!previous.files.length || !transaction.selection ||
      (transaction.startState.selection.main.empty && transaction.newSelection.main.empty))) return previous;
    const files = effect?.value ?? previous.files;
    const ranges: Range<Decoration>[] = [];
    if (files.length) {
      const text = transaction.newDoc.toString();
      for (const file of files) {
        if (!file.marker) continue;
        const first = file.at ?? text.indexOf(file.marker);
        const unique = !!file.image && first !== -1 && text.indexOf(file.marker, first + file.marker.length) === -1;
        for (let at = first; at !== -1;
          at = file.at === undefined ? text.indexOf(file.marker, at + file.marker.length) : -1) {
          if (!text.startsWith(file.marker, at)) break;
          const end = at + file.marker.length;
          const selected = transaction.newSelection.ranges.some((range) => range.from <= at && range.to >= end);
          ranges.push(Decoration.replace({ widget: new FileWidget(file, selected, unique) }).range(at, end));
        }
      }
    }
    return { files, ranges: Decoration.set(ranges, true) };
  },
  provide: (field) => [
    EditorView.decorations.from(field, (state) => state.ranges),
    EditorView.atomicRanges.of((view) => view.state.field(field).ranges),
  ],
});

export function createEditor(parent: HTMLElement, options: EditorOptions): Editor {
  const hint = new Compartment();
  const copy = (event: ClipboardEvent, editor: EditorView) => {
    if (!event.clipboardData || !options.clipboard) return false;
    const { state } = editor;
    const selection = state.selection.main;
    const line = selection.empty ? state.doc.lineAt(selection.from) : undefined;
    const text = line ? line.text : state.sliceDoc(selection.from, selection.to);
    if (!options.clipboard.copy(event.clipboardData, text, !!line)) return false;
    event.preventDefault();
    if (event.type === "cut") {
      const range = line ? { from: line.from, to: Math.min(state.doc.length, line.to + 1) } : selection;
      editor.dispatch({ changes: { from: range.from, to: range.to }, scrollIntoView: true, userEvent: "delete.cut" });
    }
    return true;
  };
  // Set while the text is replaced from outside.
  let quiet = false;
  let composing = false;
  const mention = (state: EditorState) => {
    const { head, empty } = state.selection.main;
    if (quiet || composing || !empty || state.selection.ranges.length !== 1) return;
    const part = mentionAt(state.sliceDoc(Math.max(0, head - 164), head), state.sliceDoc(head, head + 2));
    if (part === undefined) return;
    const at = head - part.length - 1;
    for (let node = syntaxTree(state).resolveInner(at, 1); node; node = node.parent!) {
      if (/^(InlineCode|FencedCode|CodeBlock|Blockquote|Link|Image|HTMLBlock|HTMLTag)$/.test(node.name)) return;
    }
    return part;
  };
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: options.text,
      extensions: [
        Prec.highest(
          EditorView.domEventHandlers({
            focus() { options.onFocus?.(true); },
            blur() { options.onFocus?.(false); },
            compositionstart() {
              composing = true;
              options.onMention?.();
            },
            compositionend(_event, editor) {
              composing = false;
              if (editor.hasFocus) options.onMention?.(mention(editor.state));
            },
            copy,
            cut: copy,
            pointerdown(event) {
              if (!(event.ctrlKey || event.metaKey) || event.button || event.shiftKey || event.altKey) return false;
              const href = (event.target as Element).closest<HTMLElement>(".cm-web")?.dataset.url;
              if (!href) return false;
              // Ctrl-click is a context gesture on macOS. Handle it before
              // the OS menu and before CodeMirror starts a second selection.
              event.preventDefault();
              openExternal(href);
              return true;
            },
            contextmenu(event) {
              if (!event.ctrlKey || !(event.target as Element).closest(".cm-web")) return false;
              event.preventDefault();
              return true;
            },
            paste(event, editor) {
              const data = event.clipboardData;
              if (!data) return false;
              // Intercept native file paste before CodeMirror replaces a
              // selection with an empty string or the image's source URI.
              if (options.onFiles && data.files.length) {
                const text = data.getData("text/plain").trim();
                const names = text.split(/\r?\n/);
                const paths = names.length === data.files.length && names.every((line, i) =>
                  line.trim().replace(/^"|"$/g, "").split(/[\\/]/).pop() === data.files[i].name);
                if (!text || paths || text === data.getData("text/uri-list").trim()) {
                  event.preventDefault();
                  options.onFiles(data.files);
                  return true;
                }
              }
              const part = options.clipboard?.paste(data);
              if (!part) return false;
              event.preventDefault();
              const { state } = editor;
              const { from, empty } = state.selection.main;
              const paste = part.linewise && empty
                ? { changes: { from: state.doc.lineAt(from).from, insert: part.text + "\n" },
                    selection: { anchor: from + part.text.length + 1 } }
                : state.replaceSelection(part.text);
              editor.dispatch(paste, { scrollIntoView: true, userEvent: "input.paste" });
              return true;
            },
            keydown(event, editor) {
              if (composing || event.isComposing || event.keyCode === 229 || editor.composing) return false;
              if (event.key === "Enter" && event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
                options.onSubmit();
                return true;
              }
              if (options.onKey?.(event)) return true;
              if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false;
              const { empty } = editor.state.selection.main;
              if (!empty || !options.browse || parent.dataset.vim === "normal") return false;
              if (event.key === "ArrowUp" || event.key === "ArrowDown") {
                return options.browse(event.key === "ArrowUp" ? 1 : -1, editor.state.doc.length === 0);
              }
              return false;
            },
          }),
        ),
        keymap.of([
          { key: "Ctrl-a", run: selectAll },
          { key: "Mod-a", run: selectAll },
          { key: "Alt-Enter", run: leaveFence },
          { key: "Enter", run: pairFence },
          { key: "Tab", run: (editor) => listIndent(editor, false), shift: (editor) => listIndent(editor, true) },
          {
            key: "Enter",
            run: insertNewlineContinueMarkupCommand({ nonTightLists: false }),
          },
          { key: "Backspace", run: deleteMarkupBackward },
          ...historyKeymap,
          ...defaultKeymap,
        ]),
        history(),
        invertedEffects.of((transaction) => {
          if (!options.clipboard || !transaction.docChanged) return [];
          let removed = false;
          transaction.changes.iterChangedRanges((from, to) => { if (to > from) removed = true; });
          if (!removed) return [];
          const restore = options.clipboard.removed(transaction.startState.doc.toString(), transaction.newDoc.toString());
          return restore ? [restoreFiles.of(restore)] : [];
        }),
        // Keep the native highlight in sync with the system's selection handles.
        phone || touch ? [] : drawSelection({ drawRangeCursor: false }),
        inlineFiles,
        editorMarkdown,
        preview,
        EditorView.lineWrapping,
        EditorView.contentAttributes.of({
          autocapitalize: "sentences", spellcheck: "false", "aria-label": t.chat.composer, "aria-autocomplete": "list",
        }),
        hint.of(placeholder(options.placeholder)),
        EditorView.updateListener.of((update) => {
          // Some IMEs repeat the same caret after committing a character.
          const moved = update.selectionSet && !update.startState.selection.eq(update.state.selection);
          if (moved || update.docChanged || syntaxTree(update.startState) !== syntaxTree(update.state)) {
            options.onFence(!!draftFence(update.state));
          }
          if (options.onMention && (moved || update.docChanged)) {
            // A click or an arrow only dismisses. Moving back across old
            // text must not reopen the menu, even at a previous trigger.
            options.onMention(update.docChanged && update.view.hasFocus ? mention(update.state) : undefined);
          }
          if (!update.docChanged || quiet) return;
          const text = update.state.doc.toString();
          for (const { effects } of update.transactions) {
            for (const effect of effects) if (effect.is(restoreFiles)) effect.value(text);
          }
          options.onChange(text);
        }),
      ],
    }),
  });
  options.onFence(!!draftFence(view.state));
  let alive = true;
  if (options.browse) {
    void import("./vim").then(({ enable }) => { if (alive) enable(view, parent); }).catch(() => {});
  }
  const resize = (phone || touch) && new ResizeObserver(() => {
    if (view.hasFocus && view.state.selection.main.empty) {
      view.dispatch({ effects: EditorView.scrollIntoView(view.state.selection.main.head, { yMargin: 4 }) });
    }
  });
  if (resize) resize.observe(view.scrollDOM);
  return {
    input: view.contentDOM,
    text: () => view.state.doc.toString(),
    insert(text, at) {
      const end = view.state.doc.length;
      const insert = at && end ? "\n\n" + text : text;
      const edit = at === "end"
        ? { changes: { from: end, insert }, selection: { anchor: end + insert.length } }
        : view.state.replaceSelection(insert);
      view.dispatch(edit, { scrollIntoView: true, userEvent: "input.paste" });
      view.focus();
    },
    complete(part, value) {
      const { from, empty } = view.state.selection.main;
      const start = from - part.length;
      if (!view.hasFocus || !empty || start < 0 || mention(view.state) !== part.slice(1)) return;
      view.dispatch({ changes: { from: start, to: from, insert: value },
        selection: { anchor: start + value.length }, scrollIntoView: true, userEvent: "input.complete" });
      view.focus();
    },
    setFiles(files) {
      view.dispatch({ effects: filesChanged.of(files) });
    },
    setText(text) {
      if (text === view.state.doc.toString()) return;
      const insert = view.state.toText(text);
      quiet = true;
      try {
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert },
          selection: { anchor: insert.length },
          annotations: Transaction.addToHistory.of(false),
        });
      } finally {
        quiet = false;
      }
    },
    leaveFence() {
      if (!composing && leaveFence(view)) view.focus();
    },
    setPlaceholder: (text) => view.dispatch({ effects: hint.reconfigure(placeholder(text)) }),
    focus: () => view.focus(),
    destroy: () => {
      alive = false;
      if (resize) resize.disconnect();
      view.destroy();
    },
  };
}
