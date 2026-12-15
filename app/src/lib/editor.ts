import { defaultKeymap, history, historyKeymap, indentLess, indentMore, selectAll } from "@codemirror/commands";
import { deleteMarkupBackward, insertNewlineContinueMarkup, markdownLanguage } from "@codemirror/lang-markdown";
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

import { HEADING, INLINE, isCodeBlock } from "./source";
import { phone, touch } from "./device";

export interface EditorOptions {
  text: string;
  placeholder: string;
  /** The text changed under the user's hands. */
  onChange: (text: string) => void;
  onSubmit: () => void;
  /** A key before the editor acts on it; true when it was taken. */
  onKey?: (event: KeyboardEvent) => boolean;
  browse?: (delta: number, boundary: boolean) => boolean;
  clipboard?: {
    copy: (data: DataTransfer, text: string) => boolean;
    paste: (data: DataTransfer) => string | undefined;
  };
}

export interface Editor {
  text(): string;
  insert(text: string): void;
  setFiles(files: InlineFile[]): void;
  /** Replaces the text, as when another device typed; the caret goes to
   *  the end. Not reported to `onChange`. */
  setText(text: string): void;
  setPlaceholder(text: string): void;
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

/** How wide `text` is in the editor's type, so that a list item's later
 *  lines can start under its first word. */
function measurer(view: EditorView): (text: string) => number {
  const canvas = document.createElement("canvas").getContext("2d");
  const known = new Map<string, number>();
  let font = "";
  return (text) => {
    if (!canvas) return 0;
    // Spelled out: a canvas does not take every `font` the page computes.
    const style = getComputedStyle(view.contentDOM);
    const now = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    if (now !== font) {
      font = now;
      known.clear();
      canvas.font = now;
    }
    let width = known.get(text);
    if (width === undefined) known.set(text, (width = canvas.measureText(text).width));
    return width;
  };
}

function decorate(view: EditorView, widthOf: (text: string) => number): DecorationSet {
  const { doc } = view.state;
  const found: Range<Decoration>[] = [];
  const eachLine = (from: number, to: number, add: (start: number, first: boolean, last: boolean) => void) => {
    for (let at = from; at <= to; ) {
      const here = doc.lineAt(at);
      add(here.from, here.from <= from, here.to >= to);
      at = here.to + 1;
    }
  };
  syntaxTree(view.state).iterate({
    enter(node) {
      const { name, from, to } = node;
      if (name === "HeaderMark" && node.node.parent?.name.startsWith("ATXHeading")) {
        const end = to + (doc.sliceString(to, to + 1) === " " ? 1 : 0);
        if (!view.state.selection.ranges.some((range) => range.head >= from && range.head <= end)) {
          found.push(Decoration.replace({}).range(from, end));
          return;
        }
      }
      const inline = INLINE[name];
      if (inline && to > from) found.push(mark(inline).range(from, to));
      const heading = HEADING.exec(name);
      if (heading) found.push(line(`cm-h cm-h${heading[1]}`).range(doc.lineAt(from).from));
      else if (name === "Blockquote") eachLine(from, to, (start) => found.push(line("cm-quote").range(start)));
      else if (isCodeBlock(name)) {
        eachLine(from, to, (start, first, last) =>
          found.push(line(`cm-fence${first ? " cm-fence-first" : ""}${last ? " cm-fence-last" : ""}`).range(start)),
        );
      } else if (name === "ListMark" && to > from) {
        const ordered = node.node.parent?.parent?.name === "OrderedList";
        found.push(mark(ordered ? "cm-number" : "cm-bullet").range(from, to));
        // Lines the item wraps onto start under its text, not its mark. A
        // bullet is as wide as the stylesheet makes it (`--cm-bullet`).
        const start = doc.lineAt(from).from;
        const lead = doc.sliceString(start, ordered ? to : from);
        const hang = `${widthOf(`${lead} `).toFixed(2)}px${ordered ? "" : " + var(--cm-bullet)"}`;
        const style = `padding-left: calc(var(--cm-pad) + ${hang}); text-indent: calc(0px - (${hang}))`;
        found.push(Decoration.line({ attributes: { style } }).range(start));
      }
    },
  });
  return Decoration.set(found, true);
}

const preview = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    private widthOf: (text: string) => number;
    constructor(view: EditorView) {
      this.widthOf = measurer(view);
      this.decorations = decorate(view, this.widthOf);
    }
    update(update: ViewUpdate) {
      if (update.docChanged || update.selectionSet || update.viewportChanged || syntaxTree(update.startState) !== syntaxTree(update.state)) {
        this.decorations = decorate(update.view, this.widthOf);
      }
    }
  },
  { decorations: (plugin) => plugin.decorations },
);

export interface InlineFile {
  marker: string;
  name: string;
  image: string | null;
  status: string;
  failed: boolean;
  remove: string;
  open: () => void;
}

class FileWidget extends WidgetType {
  constructor(readonly file: InlineFile, readonly selected: boolean) { super(); }
  eq(other: FileWidget): boolean {
    return this.selected === other.selected && this.file.marker === other.file.marker &&
      this.file.status === other.file.status && this.file.image === other.file.image;
  }
  toDOM(view: EditorView): HTMLElement {
    const root = document.createElement("span");
    root.className = `inline-upload${this.file.failed ? " failed" : ""}`;
    root.classList.toggle("selected", this.selected);
    const open = document.createElement("button");
    open.type = "button";
    open.title = this.file.status || this.file.name;
    open.onclick = this.file.open;
    if (this.file.image) {
      const image = document.createElement("img");
      image.src = this.file.image;
      image.alt = this.file.name;
      image.draggable = false;
      open.append(image);
    } else open.textContent = this.file.name;
    if (this.file.status) open.append(` · ${this.file.status}`);
    const remove = document.createElement("button");
    remove.type = "button";
    remove.setAttribute("aria-label", this.file.remove);
    remove.textContent = "×";
    remove.onclick = () => {
      const from = view.posAtDOM(root);
      view.dispatch({ changes: { from, to: from + this.file.marker.length }, userEvent: "delete" });
      view.focus();
    };
    root.append(open, remove);
    return root;
  }
}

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
        for (let at = text.indexOf(file.marker); at !== -1; at = text.indexOf(file.marker, at + file.marker.length)) {
          const end = at + file.marker.length;
          const selected = transaction.newSelection.ranges.some((range) => range.from <= at && range.to >= end);
          ranges.push(Decoration.replace({ widget: new FileWidget(file, selected) }).range(at, end));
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

function listIndent(view: EditorView, out: boolean): boolean {
  const { doc, selection } = view.state;
  const first = doc.lineAt(selection.main.from);
  if (!/^\s*(?:[-+*]|\d+[.)])\s/.test(first.text)) return false;
  return out ? indentLess(view) : indentMore(view);
}

export function createEditor(parent: HTMLElement, options: EditorOptions): Editor {
  const hint = new Compartment();
  const copy = (event: ClipboardEvent, editor: EditorView) => {
    const { from, to } = editor.state.selection.main;
    if (!event.clipboardData || from === to ||
        !options.clipboard?.copy(event.clipboardData, editor.state.sliceDoc(from, to))) return false;
    event.preventDefault();
    if (event.type === "cut") editor.dispatch(editor.state.replaceSelection(""), { userEvent: "delete.cut" });
    return true;
  };
  // Set while the text is replaced from outside.
  let quiet = false;
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: options.text,
      extensions: [
        Prec.highest(
          EditorView.domEventHandlers({
            copy,
            cut: copy,
            paste(event, editor) {
              const text = event.clipboardData && options.clipboard?.paste(event.clipboardData);
              if (!text) return false;
              event.preventDefault();
              editor.dispatch(editor.state.replaceSelection(text), { scrollIntoView: true, userEvent: "input.paste" });
              return true;
            },
            keydown(event, editor) {
              if (event.isComposing || event.keyCode === 229 || editor.composing) return false;
              if (event.key === "Enter" && event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
                options.onSubmit();
                return true;
              }
              if (options.onKey?.(event)) return true;
              if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false;
              const { head, empty } = editor.state.selection.main;
              if (!empty || !options.browse || parent.dataset.vim === "normal") return false;
              if (event.key === "ArrowUp") return options.browse(1, editor.state.doc.lineAt(head).number === 1);
              if (event.key === "ArrowDown") {
                return options.browse(-1, editor.state.doc.lineAt(head).number === editor.state.doc.lines);
              }
              return false;
            },
          }),
        ),
        keymap.of([
          { key: "Ctrl-a", run: selectAll },
          { key: "Mod-a", run: selectAll },
          { key: "Tab", run: (editor) => listIndent(editor, false), shift: (editor) => listIndent(editor, true) },
          {
            key: "Enter",
            run: insertNewlineContinueMarkup,
          },
          { key: "Backspace", run: deleteMarkupBackward },
          ...historyKeymap,
          ...defaultKeymap,
        ]),
        history(),
        drawSelection({ drawRangeCursor: false }),
        inlineFiles,
        markdownLanguage,
        preview,
        EditorView.lineWrapping,
        EditorView.contentAttributes.of({ autocapitalize: "sentences", spellcheck: "false" }),
        hint.of(placeholder(options.placeholder)),
        EditorView.updateListener.of((update) => {
          if (update.docChanged && !quiet) options.onChange(update.state.doc.toString());
        }),
      ],
    }),
  });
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
    text: () => view.state.doc.toString(),
    insert(text) {
      view.dispatch(view.state.replaceSelection(text), { scrollIntoView: true, userEvent: "input.paste" });
      view.focus();
    },
    setFiles(files) {
      view.dispatch({ effects: filesChanged.of(files) });
    },
    setText(text) {
      if (text === view.state.doc.toString()) return;
      quiet = true;
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: text },
        selection: { anchor: text.length },
        annotations: Transaction.addToHistory.of(false),
      });
      quiet = false;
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
