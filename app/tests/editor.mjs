import assert from "node:assert/strict";
import { test } from "node:test";
import { insertNewlineContinueMarkupCommand, markdownLanguage } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import { editorMarkdown, leaveFence, pairFence } from "../src/lib/editorMarkdown.ts";

test("plain pastes and the following edit bypass per-character Markdown rules", () => {
  // Count parser calls instead of asserting a wall-clock budget on CI.
  let calls = 0;
  const parser = editorMarkdown.parser.configure({
    parseInline: [{
      name: "Probe",
      before: "Escape",
      parse() { calls++; return -1; },
    }],
  });
  const lines = Array(1728).fill("Abc09+/=".repeat(128));
  for (const separator of ["", "\n"]) {
    const paste = lines.join(separator);
    for (const text of [paste, paste + "继续，下一步。🧶"]) {
      const tree = parser.parse(text);
      assert.equal(tree.length, text.length);
      assert.equal(tree.toString(), "Document(Paragraph)");
      assert.equal(calls, 0);
    }
  }
  parser.parse("**bold**");
  assert.ok(calls > 0);
});

test("composer Markdown preserves node types and source positions", () => {
  function nodes(parser, text) {
    const found = [];
    parser.parse(text).iterate({ enter({ name, from, to }) { found.push([name, from, to]); } });
    return found;
  }
  for (const text of [
    "plain words\nmore words\n===\n\n# Title",
    "> first\n> second\n\n- one\n- [x] done\n\n1. ordered",
    "a  \nb   \nc\\\nd",
    "www.example.org user@example.org https://example.org [label](https://example.org)",
    "www.example.org https://example.org [label](https://example.org) ![a](x)",
    "http://example.test a_b.1+2@example.org mailto:test@example.org",
    "a  b   c   \n**加粗** *斜体* ~~test~~ :wave: ^3^ x~2~",
    "**bold** *em* _also_ ~~strike~~ :wave: x^2^ a~b~ &amp; `code`",
    "中文 👋 @{file} ![image](example.png) <span>text</span>",
    "| first | second |\n|---|---|\n| a | b |\n\n```js\nconst x = 1\n```",
  ]) {
    const large = "经纬线。. ".repeat(220);
    for (const sample of [text, large + text + large, `- ${large}${text}${large}`]) {
      assert.deepEqual(nodes(editorMarkdown.parser, sample), nodes(markdownLanguage.parser, sample));
    }
  }
});

test("Markdown commands still continue lists after plain text", () => {
  const doc = "- first";
  let state = EditorState.create({ doc, selection: { anchor: doc.length }, extensions: [editorMarkdown] });
  const enter = insertNewlineContinueMarkupCommand({ nonTightLists: false });
  assert.ok(enter({ state, dispatch: (transaction) => { state = transaction.state; } }));
  assert.equal(state.doc.toString(), "- first\n- ");
  assert.equal(state.selection.main.head, state.doc.length);
});

test("a new code block keeps the caret inside and lets prose resume below it", () => {
  for (const [start, end] of [["```markdown", "```"], ["  ~~~~js", "  ~~~~"]]) {
    const doc = "Before\n" + start;
    let state = EditorState.create({ doc, selection: { anchor: doc.length }, extensions: [editorMarkdown] });
    const dispatch = transaction => { state = transaction.state; };
    assert.ok(pairFence({ state, dispatch }));
    assert.equal(state.doc.toString(), doc + "\n\n" + end);
    assert.equal(state.selection.main.head, doc.length + 1);
    assert.ok(!pairFence({ state, dispatch }));
    assert.ok(leaveFence({ state, dispatch }));
    assert.equal(state.doc.toString(), doc + "\n\n" + end + "\n");
    assert.equal(state.selection.main.head, state.doc.length);
    assert.ok(!leaveFence({ state, dispatch }));
  }
});

test("leaving a pasted fence preserves the text after it and reuses an empty line", () => {
  const source = "```js\nvalue";
  const closed = source + "\n```";
  for (const [doc, expected] of [
    [source, closed + "\n"], [source + "\n", closed + "\n"], [closed, closed + "\n"],
    [closed + "\nAfter", closed + "\n\nAfter"], [closed + "\n\nAfter", closed + "\n\nAfter"],
  ]) {
    let state = EditorState.create({ doc, selection: { anchor: source.length }, extensions: [editorMarkdown] });
    const dispatch = transaction => { state = transaction.state; };
    assert.ok(!pairFence({ state, dispatch }));
    assert.ok(leaveFence({ state, dispatch }));
    assert.equal(state.doc.toString(), expected);
    assert.equal(state.selection.main.head, closed.length + 1);
  }
  for (const doc of ["- ```js", "> ```", "inline `code`", "plain"]) {
    const state = EditorState.create({ doc, selection: { anchor: doc.length }, extensions: [editorMarkdown] });
    assert.ok(!pairFence({ state, dispatch: assert.fail }));
    assert.ok(!leaveFence({ state, dispatch: assert.fail }));
  }
});

test("thread completion only takes an entire token at the caret", async () => {
  const { mentionAt } = await import("../src/lib/mention.ts");
  assert.equal(mentionAt("@", ""), "");
  assert.equal(mentionAt("长输入".repeat(1000) + "，@方案-2", "。下一句"), "方案-2");
  assert.equal(mentionAt("开始\n@项目", " "), "项目");
  assert.equal(mentionAt("接手@方案", ""), "方案");
  assert.equal(mentionAt("接手＠", ""), "");
  for (const before of [
    "name@host", "name＠host", "url/@foo", "@!", "@!a", "@{id}", "@@", "@foo ",
    "@foo\n", "@之后，", "@foo.bar!", "@a@b", "\\@literal", "@" + "x".repeat(81),
  ]) assert.equal(mentionAt(before, ""), undefined, before);
  for (const after of ["word", "续", ".org", "{id}", "@"]) assert.equal(mentionAt("@test", after), undefined);
});

test("project marks are stable across reloads and distinguish nearby project IDs", async () => {
  const { fabric } = await import("../src/lib/patterns.ts");
  const colors = Array.from({ length: 8 }, (_, i) => fabric("project-" + i));
  assert.equal(new Set(colors).size, 8);
  assert.equal(fabric("project-3"), colors[3]);
});

test("sent Markdown distinguishes quote markers from literal text and preserves source", async (t) => {
  const { registerHooks } = await import("node:module");
  const hooks = registerHooks({
    resolve(name, context, next) {
      return next(name === "./html" && context.parentURL.endsWith("/lib/source.ts") ? "./html.ts" : name, context);
    },
  });
  t.after(() => hooks.deregister());
  const { sourceHtml } = await import("../src/lib/source.ts");
  const { unescapeHtml } = await import("../src/lib/html.ts");
  const sample = [
    "> **Compare** `a > b`", "> > Nested", "> - [X] Ready", "> - [ ] Later", "",
    "9. One", "10. Two", "    - Child", "", "a > b", "", "```", "> literal", "```",
  ];
  const html = sourceHtml(sample.join("\n"));
  const restored = html.split("</div>").slice(0, -1).map((line) => unescapeHtml(line.replace(/<[^>]*>/g, "")));
  assert.deepEqual(restored, sample);
  assert.equal(html.match(/cm-quote-prefix/g).length, 5);
  assert.match(html, /cm-nested-quote/);
  assert.match(html, /cm-task done/);
  assert.equal(html.match(/cm-task-prefix/g).length, 2);
  assert.equal(html.match(/cm-delimiter/g).length, 4);
  assert.match(html, /&gt; literal/);
  assert.match(html, /a &gt; b/);
  const leads = (source) => [...sourceHtml(source).matchAll(/--lead: ([\d.]+)em/g)].map((m) => Number(m[1]));
  assert.deepEqual(leads("> - [x] Item"), leads("- [ ] Item"));
  assert.ok(leads("  - Item")[0] > leads("- Item")[0]);
  const [nine, ten, child, separate] = leads("9. One\n10. Two\n    - Child\n\nBreak\n\n1. One");
  assert.equal(nine, ten);
  assert.ok(child > ten && separate < nine);

  const mixed = "- Look at **\ufffc** and \ufffc\n- <span data-inline></span> \ufffc";
  const inline = sourceHtml(mixed, [mixed.indexOf("\ufffc"), mixed.indexOf("and ") + 4]);
  assert.equal(inline.match(/<span data-inline>/g).length, 2);
  assert.equal(inline.match(/cm-item/g).length, 2);
  assert.match(inline, /&lt;span data-inline&gt;&lt;\/span&gt; \ufffc/);
});
