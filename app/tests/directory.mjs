import assert from "node:assert/strict";
import { test } from "node:test";
import { directory, machinePins } from "../src/lib/directory.ts";

const thread = (id, project_id, created_at, pinned = true) => ({
  id, project_id, created_at, updated_at: created_at, title: "Notes", pinned, archived: null,
});
const ids = (rows) => rows.map((row) => row.id);

test("a thread appears once, with pins scoped to the selected machine's projects", () => {
  const sessions = [
    thread("a", "atlas", 1), thread("b", "trails", 2), thread("c", "remote", 3),
    thread("d", "trails", 4, false), { ...thread("e", "atlas", 5), archived: "revision" },
  ];
  const { projects, pinned } = directory(sessions);
  assert.deepEqual(ids([...projects.values()].flat()), ["d"]);
  assert.deepEqual(ids(machinePins(pinned, [{ id: "atlas" }, { id: "trails" }], [])), ["b", "a"]);
  assert.deepEqual(ids(machinePins(pinned, [{ id: "remote" }], [])), ["c"]);
  sessions[1].pinned = false;
  const changed = directory(sessions);
  assert.deepEqual(ids(changed.projects.get("trails")), ["b", "d"]);
  assert.deepEqual(ids(changed.pinned), ["a", "c"]);
});

test("pin order survives activity, refreshed rows, project moves and stale preferences", () => {
  const pins = [thread("a", "atlas", 1), thread("b", "trails", 2), thread("c", "atlas", 2)];
  const projects = [{ id: "atlas" }, { id: "trails" }];
  const order = ["removed", "a"];
  assert.deepEqual(ids(machinePins(pins, projects, order)), ["a", "b", "c"]);
  const next = structuredClone(pins);
  Object.assign(next[2], { title: "New title", unread: true, updated_at: 40, project_id: "trails" });
  assert.deepEqual(ids(machinePins(next.reverse(), projects.reverse(), order)), ["a", "b", "c"]);
  assert.deepEqual(ids(machinePins(next, projects, ["c", "b", "a"])), ["c", "b", "a"]);
  assert.deepEqual(ids(pins), ["a", "b", "c"]);
});
