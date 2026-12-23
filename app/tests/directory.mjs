import assert from "node:assert/strict";
import { test } from "node:test";
import { directory, lineage, orderedPins, pinOrders, updatePins } from "../src/lib/directory.ts";
import { checkoutKey } from "../src/lib/paths.ts";

test("Git and Windows restore paths identify the same checkout without folding directory names", () => {
  assert.equal(checkoutKey(String.raw`\\?\C:\repo\.weft\worktrees\topic`), checkoutKey("c:/repo/.weft/worktrees/topic"));
  assert.equal(checkoutKey(String.raw`\\?\UNC\host\share\repo`), checkoutKey("//host/share/repo"));
  assert.notEqual(checkoutKey("C:/repo/A"), checkoutKey("C:/repo/a"));
  assert.notEqual(checkoutKey("/repo/a\\b"), checkoutKey("/repo/a/b"));
});

const thread = (id, project_id, created_at, pinned = true) => ({
  id, project_id, created_at, updated_at: created_at, title: "Notes", pinned, archived: null,
});
const ids = (rows) => rows.map((row) => row.id);
const projects = [
  { id: "atlas", machine_id: "desk" }, { id: "trails", machine_id: "desk" }, { id: "remote", machine_id: "lab" },
];

test("pins appear once across machines, including offline machines, and leave on archive or unpin", () => {
  const sessions = [
    thread("a", "atlas", 1), thread("b", "trails", 2), thread("c", "remote", 3),
    thread("d", "trails", 4, false), { ...thread("e", "atlas", 5), archived: "revision" },
  ];
  const machines = [{ id: "desk" }, { id: "lab", online: false }];
  const { projects: groups, pinned } = directory(sessions);
  assert.deepEqual(ids([...groups.values()].flat()), ["d"]);
  assert.deepEqual(ids(orderedPins(pinned, projects, machines)), ["b", "a", "c"]);
  assert.deepEqual(ids(orderedPins(pinned, projects, [machines[1]])), ["c"]);
  sessions[1].pinned = false;
  const changed = directory(sessions);
  assert.deepEqual(ids(changed.projects.get("trails")), ["b", "d"]);
  assert.deepEqual(ids(orderedPins(changed.pinned, projects, machines)), ["a", "c"]);
});

test("pin order survives activity, refreshed rows, project moves and stale preferences", () => {
  const pins = [thread("a", "atlas", 1), thread("b", "trails", 2), thread("c", "atlas", 2)];
  const machines = [{ id: "desk", pin_order: ["removed", "a"] }];
  assert.deepEqual(ids(orderedPins(pins, projects, machines)), ["a", "b", "c"]);
  const next = structuredClone(pins);
  Object.assign(next[2], { title: "New title", unread: true, updated_at: 40, project_id: "trails" });
  assert.deepEqual(ids(orderedPins(next.reverse(), projects.toReversed(), machines)), ["a", "b", "c"]);
  machines[0].pin_order = ["c", "b", "a"];
  assert.deepEqual(ids(orderedPins(next, projects, machines)), ["c", "b", "a"]);
  assert.deepEqual(ids(pins), ["a", "b", "c"]);
});

test("global ranks interleave machines without putting foreign IDs in a machine backup", () => {
  const pins = [thread("a", "atlas", 1), thread("b", "trails", 2), thread("c", "remote", 3)];
  const orders = pinOrders(["a", "c", "b"], (id) => id === "c" ? "lab" : "desk");
  const machines = [...orders].map(([id, order]) => ({ id, ...order }));
  assert.deepEqual(ids(orderedPins(pins, projects, machines.toReversed())), ["a", "c", "b"]);
  assert.deepEqual(ids(orderedPins(pins, projects, [machines[0]])), ["a", "b"]);
  const next = updatePins(machines[1], "d", true, machines);
  const updated = [machines[0], { id: "lab", ...next }];
  assert.deepEqual(ids(orderedPins([...pins, thread("d", "remote", 0)], projects, updated)), ["d", "a", "c", "b"]);
  assert.deepEqual(updatePins(updated[1], "d", false, updated), orders.get("lab"));
  assert.equal(pinOrders(["lost"], () => undefined), undefined);
});

test("new pins precede unranked machine orders, including after removing an unranked pin", () => {
  const desk = { id: "desk", pin_order: ["a", "b"] };
  const lab = { id: "lab", pin_order: ["c"] };
  const pins = [thread("a", "atlas", 1), thread("b", "trails", 2), thread("c", "remote", 3)];
  const machines = [desk, { ...lab, ...updatePins(lab, "d", true, [desk, lab]) }];
  assert.deepEqual(ids(orderedPins([...pins, thread("d", "remote", 0)], projects, machines)), ["d", "a", "b", "c"]);
  assert.deepEqual(updatePins(machines[1], "c", false, machines), { pin_order: ["d"], pin_ranks: [1] });
});

test("the most recent activity moves a whole family and orders sibling branches", () => {
  const rows = [thread("parent", "atlas", 1), thread("other", "atlas", 4),
    { ...thread("older", "atlas", 2), forked_from: "parent" },
    { ...thread("newer", "atlas", 3), forked_from: "parent" },
    { ...thread("child", "atlas", 5), forked_from: "older" }];
  const active = lineage(rows);
  assert.deepEqual(ids(active.order), ["parent", "older", "child", "newer", "other"]);
  assert.equal(active.depths.get("child"), 2);
  rows[1].updated_at = 6;
  assert.equal(lineage(rows).order[0].id, "other");
  rows[3].updated_at = 7;
  assert.deepEqual(ids(lineage(rows.toReversed()).order), ["parent", "newer", "older", "child", "other"]);
  assert.deepEqual(ids(lineage(rows.slice(1)).order), ["newer", "other", "older", "child"]);
});

test("a long chain of forks can move without recursion or detaching a child", () => {
  const rows = Array.from({ length: 5000 }, (_, i) => ({
    ...thread(String(i), "atlas", i), forked_from: i ? String(i - 1) : null,
  }));
  const tree = lineage([...rows, thread("peer", "atlas", 0)]);
  assert.equal(tree.depths.get("4999"), 4999);
  assert.deepEqual(ids(tree.order), [...ids(rows), "peer"]);
});
