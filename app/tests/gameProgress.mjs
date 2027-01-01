import assert from "node:assert/strict";
import { test } from "node:test";

import { compareProgress, progressPlan } from "../src/lib/gameProgress.ts";

const receipt = "id.saved.peers";

test("a shared checkpoint follows the latest accepted move without an upload echo", () => {
  assert.equal(progressPlan(null, undefined, null, "peers"), "idle");
  assert.equal(progressPlan(null, "new", null, "peers"), "read");
  assert.equal(progressPlan("saved", "new", receipt, "peers"), "read");
  assert.equal(progressPlan("saved", "id", receipt, "peers"), "idle");
  assert.equal(progressPlan("saved", "id", receipt, "newPeers"), "write");
  assert.equal(progressPlan("saved", "new", receipt, "newPeers"), "read");
});

test("unpublished edits only advance their own base, even after an offline change of device", () => {
  assert.equal(progressPlan("new", undefined, null, "peers"), "write");
  assert.equal(progressPlan("new", "id", receipt, "peers"), "write");
  assert.equal(progressPlan("new", "other", receipt, "peers"), "compare");
  assert.equal(progressPlan("new", "id", null, "peers"), "compare");
});

test("a different independent device save needs a decision even if that device had fully synced", () => {
  const independent = "a".repeat(96);
  assert.equal(progressPlan("local", "new", independent, "peers"), "compare");
  assert.equal(compareProgress("local", "remote", independent), "conflict");
  assert.equal(compareProgress("local", "local", independent), "read");
});

test("an audience-only revision is safe to advance without discarding unsent progress", () => {
  assert.equal(compareProgress("edit", "saved", receipt), "write");
  assert.equal(compareProgress("edit", "edit", receipt), "read");
  assert.equal(compareProgress("edit", "other", receipt), "conflict");
});

test("losing an acknowledgement cannot make an offline undo look clean", () => {
  const sending = "id.edited.peers.next";
  assert.equal(progressPlan("saved", "next", sending, "peers"), "write");
  assert.equal(progressPlan("edited", "next", sending, "peers"), "idle");
  assert.equal(progressPlan("edited", "id", sending, "peers"), "write");
  assert.equal(progressPlan("saved", "other", sending, "peers"), "compare");
  assert.equal(progressPlan("edited", "other", sending, "peers", "next"), "read");
  assert.equal(progressPlan("saved", "other", sending, "peers", "next"), "compare");
  assert.equal(progressPlan("saved", "next", ".edited.peers.next", "peers"), "write");
});
