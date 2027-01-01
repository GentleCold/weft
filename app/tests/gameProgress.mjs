import assert from "node:assert/strict";
import { test } from "node:test";

import { progressPlan } from "../src/lib/gameProgress.ts";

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
