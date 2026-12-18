import assert from "node:assert/strict";
import { test } from "node:test";
import { insertNewlineContinueMarkupCommand, markdownLanguage } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import { editorMarkdown } from "../src/lib/editorMarkdown.ts";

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

test("thread avatars cover 64 distinct, stable pattern and palette combinations", async () => {
  const { PATTERNS } = await import("../src/lib/patterns.ts");
  assert.equal(PATTERNS.length, 64);
  assert.equal(new Set(PATTERNS.map(pattern => JSON.stringify(pattern))).size, 64);
  assert.equal(new Set(PATTERNS.map(pattern => pattern.cloth)).size, 8);
  assert.equal(new Set(PATTERNS.map(pattern => JSON.stringify(pattern.paths))).size, 8);
});
