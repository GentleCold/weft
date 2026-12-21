import assert from "node:assert/strict";
import { test } from "node:test";
import { directory, orderedPins, pinOrders, updatePins } from "../src/lib/directory.ts";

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
