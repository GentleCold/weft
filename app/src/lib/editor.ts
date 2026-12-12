// The message box's editor: plain text that is Markdown, shown the way it
// will read. The text stays exactly what was typed: nothing is hidden or
// rewritten, the marks are only set quieter and what they mark is set as
// what it is (bold, code, a heading, a list with its dots).

import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { deleteMarkupBackward, insertNewlineContinueMarkup, markdownLanguage } from "@codemirror/lang-markdown";
import { syntaxTree } from "@codemirror/language";
import { Compartment, EditorState, Prec, type Range } from "@codemirror/state";
import {
  Decoration,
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
  /** Whether Enter sends; where it does not, it is a new line. */
  enterSends: boolean;
  /** The text changed under the user's hands. */
  onChange: (text: string) => void;
  onSubmit: () => void;
  /** A key before the editor acts on it; true when it was taken. */
  onKey?: (event: KeyboardEvent) => boolean;
}

export interface Editor {
  text(): string;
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
      if (update.docChanged || update.viewportChanged || syntaxTree(update.startState) !== syntaxTree(update.state)) {
        this.decorations = decorate(update.view, this.widthOf);
      }
    }
  },
  { decorations: (plugin) => plugin.decorations },
);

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
            run: (target) => {
              if (!options.enterSends) return insertNewlineContinueMarkup(target);
              options.onSubmit();
              return true;
            },
          },
          { key: "Shift-Enter", run: insertNewlineContinueMarkup },
          { key: "Backspace", run: deleteMarkupBackward },
          ...historyKeymap,
          ...defaultKeymap,
        ]),
        history(),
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
    setText(text) {
      if (text === view.state.doc.toString()) return;
      quiet = true;
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: text },
        selection: { anchor: text.length },
      });
      quiet = false;
    },
    setPlaceholder: (text) => view.dispatch({ effects: hint.reconfigure(placeholder(text)) }),
    focus: () => view.focus(),
    destroy: () => view.destroy(),
  };
}
