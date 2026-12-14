// The message box's editor: plain text that is Markdown, shown the way it
// will read. The text stays exactly what was typed: nothing is hidden or
// rewritten, the marks are only set quieter and what they mark is set as
// what it is (bold, code, a heading, a list with its dots).

import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { deleteMarkupBackward, insertNewlineContinueMarkup, markdownLanguage } from "@codemirror/lang-markdown";
import { syntaxTree } from "@codemirror/language";
import { Compartment, EditorState, Prec, type Range, StateEffect, StateField, Transaction } from "@codemirror/state";
import {
  Decoration,
  WidgetType,
  type DecorationSet,
  EditorView,
  keymap,
  placeholder,
  ViewPlugin,
  type ViewUpdate,
} from "@codemirror/view";

import { HEADING, INLINE, isCodeBlock } from "./source";

export interface EditorOptions {
  text: string;
  placeholder: string;
  /** The text changed under the user's hands. */
  onChange: (text: string) => void;
  onSubmit: () => void;
  /** A key before the editor acts on it; true when it was taken. */
  onKey?: (event: KeyboardEvent) => boolean;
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
  constructor(readonly file: InlineFile) { super(); }
  eq(other: FileWidget): boolean {
    return this.file.marker === other.file.marker && this.file.status === other.file.status;
  }
  toDOM(view: EditorView): HTMLElement {
    const root = document.createElement("span");
    root.className = `inline-upload${this.file.failed ? " failed" : ""}`;
    const open = document.createElement("button");
    open.type = "button";
    open.title = this.file.status || this.file.name;
    open.onclick = this.file.open;
    if (this.file.image) {
      const image = document.createElement("img");
      image.src = this.file.image;
      image.alt = this.file.name;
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
    if (!transaction.docChanged && !effect) return previous;
    const files = effect?.value ?? previous.files;
    const ranges: Range<Decoration>[] = [];
    if (files.length) {
      const text = transaction.newDoc.toString();
      for (const file of files) {
        const mark = Decoration.replace({ widget: new FileWidget(file) });
        for (let at = text.indexOf(file.marker); at !== -1; at = text.indexOf(file.marker, at + file.marker.length)) {
          ranges.push(mark.range(at, at + file.marker.length));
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
  // Set while the text is replaced from outside.
  let quiet = false;
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: options.text,
      extensions: [
        Prec.highest(
          EditorView.domEventHandlers({
            keydown: (event) => {
              if (!options.onKey?.(event)) return false;
              event.preventDefault();
              return true;
            },
          }),
        ),
        keymap.of([
          {
            key: "Enter",
            run: insertNewlineContinueMarkup,
          },
          { key: "Shift-Enter", run: () => { options.onSubmit(); return true; } },
          { key: "Backspace", run: deleteMarkupBackward },
          ...historyKeymap,
          ...defaultKeymap,
        ]),
        history(),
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
    destroy: () => view.destroy(),
  };
}
