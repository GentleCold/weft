import assert from "node:assert/strict";
import { test } from "node:test";
import { HIT_LIMIT, patchHits, threadPage } from "../src/lib/find.ts";
import { diffOffsets } from "../src/lib/diffContext.ts";
import { parseDiff, splitRows } from "../src/lib/diff.ts";
import { patchWord, symbolGesture } from "../src/lib/symbols.ts";

test("releasing the modifier before the mouse cannot turn a jump into a plain click", () => {
  globalThis.document = { documentElement: { hasAttribute: () => false } };
  try {
    const gesture = symbolGesture();
    for (const modifier of ["ctrlKey", "metaKey"]) {
      assert.ok(gesture.press({ button: 0, [modifier]: true }));
      assert.equal(gesture.plain({}), false);
      assert.equal(gesture.press({ button: 0, ctrlKey: false, metaKey: false }), false);
      assert.equal(gesture.plain({}), true);
    }
  } finally {
    delete globalThis.document;
  }
});

test("find follows both sides of a split, counts context once and skips headers and gaps", () => {
  const { lines } = parseDiff("@@ -1,2 +1,2 @@ A.\n a.\n-🧵A. aa\n+a.a.");
  const rows = [{ gap: { before: 1, after: 1 } }, ...splitRows(lines)];
  assert.deepEqual(patchHits(rows, "a."), [
    { row: 2, right: false, start: 0, end: 2 },
    { row: 3, right: false, start: 2, end: 4 },
    { row: 3, right: true, start: 0, end: 2 },
    { row: 3, right: true, start: 2, end: 4 },
  ]);
  assert.equal(patchHits(rows, "").length, 0);
});

test("diff matches include off-screen rows and cap pathological queries", () => {
  const rows = Array.from({ length: 420 }, () => ({ left: { text: "..." } }));
  rows.push({ left: { text: "x".repeat(5000) } });
  const hits = patchHits(rows, "x");
  assert.equal(hits[0].row, 420);
  assert.equal(hits.length, HIT_LIMIT);
});

test("older thread matches resume before the last visible ordinal, including sparse history", () => {
  const all = Array.from({ length: 95 }, (_, i) => ({ id: String(i), ordinal: 3 * i + 1, text: "old" }));
  const hits = [];
  let before;
  do {
    const next = threadPage("selected", all.filter((row) => before === undefined || row.ordinal < before).slice(-32));
    hits.push(...next.hits);
    before = next.before;
  } while (before !== undefined);
  assert.deepEqual(hits.map((hit) => hit.item_id), all.map((row) => row.id).reverse());
  assert.ok(hits.every((hit) => hit.session_id === "selected" && hit.excerpt === "old"));
});

test("large document jumps remain inside a bounded physical scroll range", async () => {
  const { documentWindow, SCROLL_LIMIT } = await import("../src/lib/documents.ts");
  const total = 48_000_000;
  assert.deepEqual(documentWindow(1000, 800), { height: 1000, origin: 0 });
  for (const offset of [0, 8456102, 35555222, total - 500]) {
    const { origin, height } = documentWindow(total, offset);
    assert.equal(height, SCROLL_LIMIT);
    assert.ok(origin >= 0 && origin + height <= total);
    assert.ok(offset >= origin && offset + 500 <= origin + height);
  }
});

test("resolving a trailing context gap retains measured padding in a long wrapped diff", () => {
  const gap = { before: 1, after: 1 };
  const rows = [{ gap }, ...Array.from({ length: 8 }, () => ({ left: { text: "wrapped" } }))];
  const old = diffOffsets([...rows, { gap: { before: 9, after: 9 } }], 4);
  old.tops = [0, 230, 482, 540];
  const next = diffOffsets([{ gap, hidden: 1 }, ...rows.slice(1)], 4, old);
  assert.deepEqual(next.tops, [0, 230, 482, 502]);
  const split = rows.map((row) => ({ ...row, right: row.left }));
  assert.deepEqual(diffOffsets(split, 4, old).tops, [0, 80, 160, 180]);
});

test("a refreshed patch preserves measurements only for compatible blocks", () => {
  const items = Array.from({ length: 12 }, (_, i) => ({ left: { kind: "add", text: "wrapped " + i } }));
  items[0] = { left: { kind: "hunk", text: "@@ -0,0 +1,11 @@" } };
  const old = { items, tops: [0, 120, 310, 480] };
  const next = structuredClone(items);
  next[0].left.text = "@@ -0,0 +1,12 @@";
  next[5].left.text = "edited";
  assert.deepEqual(diffOffsets(next, 4, old).tops, [0, 120, 200, 370]);
});

test("diff word motions cross unmounted groups, wrap, and keep the side of a paired change", () => {
  const rows = [
    { left: { before: 1, text: "old" }, right: { after: 1, text: "first next" } },
    ...Array.from({ length: 500 }, (_, i) => ({ right: { after: i + 2, text: "1234" } })),
    { right: { after: 502, text: "last" } },
  ];
  const old = patchWord(rows, true, false).token;
  assert.equal(old.before, true);
  const first = patchWord(rows, true, false, old).token;
  assert.equal(first.name, "first");
  assert.deepEqual(patchWord(rows, true, false, { line: 1, before: false }).token, first);
  assert.deepEqual(patchWord(rows, true, true, { line: 1, before: true }).token, old);
  const next = patchWord(rows, true, false, first).token;
  const last = patchWord(rows, true, false, next);
  assert.equal(last.index, 501);
  assert.equal(last.token.name, "last");
  assert.deepEqual(patchWord(rows, true, true, last.token).token, next);
  assert.deepEqual(patchWord(rows, true, false, last.token).token, old);
  assert.equal(patchWord([], false, false), undefined);
});
