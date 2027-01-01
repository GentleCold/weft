import assert from "node:assert/strict";
import { test } from "node:test";

import { acknowledged, compareProgress, pendingReceipt, progressPlan } from "../src/lib/gameProgress.ts";

const receipt = "id.saved.peers";

test("only a confirmed upload wakes sibling windows to clear a resolved conflict", () => {
  const pending = pendingReceipt("id", "edit", "peers", "next", receipt);
  assert.equal(acknowledged(receipt, pending), false);
  assert.equal(acknowledged(pending, receipt), false);
  assert.equal(acknowledged(pending, "next.edit.peers"), true);
  assert.equal(acknowledged(pending, "next.other.peers"), false);
});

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
  const sending = pendingReceipt("id", "edited", "peers", "next", receipt);
  assert.equal(progressPlan("saved", "next", sending, "peers"), "write");
  assert.equal(progressPlan("edited", "next", sending, "peers"), "idle");
  assert.equal(progressPlan("edited", "id", sending, "peers"), "write");
  assert.equal(progressPlan("saved", "other", sending, "peers"), "compare");
  assert.equal(progressPlan("edited", "other", sending, "peers", "next"), "read");
  assert.equal(progressPlan("edited", "later", sending, "peers", "other", "next"), "read");
  assert.equal(progressPlan("saved", "later", sending, "peers", "other", "next"), "compare");
  assert.equal(progressPlan("edited", "later", sending, "peers", "other", "id"), "compare");
  assert.equal(progressPlan("saved", "other", sending, "peers", "next"), "compare");
  assert.equal(progressPlan("saved", "next", ".edited.peers.next", "peers"), "write");
});

test("re-encrypting the verified base can race a disconnected upload and retry", () => {
  const first = pendingReceipt("id", "edit", "peers", "proposal", receipt);
  const retry = pendingReceipt("id", "revised", "peers", "retry", first);
  assert.equal(progressPlan("revised", "shared", retry, "more", "id"), "compare");
  assert.equal(compareProgress("revised", "saved", retry, "id"), "write");
  assert.equal(compareProgress("revised", "different", retry, "id"), "conflict");
  assert.equal(compareProgress("revised", "saved", retry, "retry"), "conflict");
  const accepted = pendingReceipt("retry", "new", "more", "next", retry);
  assert.equal(compareProgress("new", "revised", accepted, "retry"), "write");
  const advanced = pendingReceipt("other", "new", "more", "next", retry, "observed");
  assert.equal(compareProgress("new", "observed", advanced, "other"), "write");
});

test("an interrupted rewrap stays clean when another player advances", () => {
  const sending = pendingReceipt("id", "saved", "more", "rewrap", receipt);
  assert.equal(progressPlan("saved", "id", sending, "more"), "write");
  assert.equal(progressPlan("saved", "other", sending, "more", "id"), "read");
  assert.equal(progressPlan("edited", "other", sending, "more", "id"), "compare");
  assert.equal(compareProgress("edited", "saved", sending, "anotherRewrap"), "write");
  assert.equal(compareProgress("edited", "different", sending, "anotherRewrap"), "conflict");
});

test("a second window cannot turn an in-flight undo into a clean rewrap", () => {
  const move = pendingReceipt("id", "edit", "peers", "proposal", receipt);
  const undo = pendingReceipt("id", "saved", "peers", "undo", move);
  const retry = pendingReceipt("id", "saved", "peers", "retry", undo);
  const observed = pendingReceipt("id", "saved", "peers", "undo", move, "saved");
  const rechecked = pendingReceipt("id", "saved", "peers", "retry", observed, "saved");
  for (const mark of [undo, retry, observed, rechecked]) {
    assert.equal(progressPlan("saved", "proposal", mark, "peers", "id"), "compare");
    assert.equal(compareProgress("saved", "edit", mark, "id"), "conflict");
  }
});

test("an independent edit matching an uncommitted proposal is not an acknowledged base", () => {
  const proposal = pendingReceipt("id", "edit", "peers", "proposal", receipt);
  assert.equal(progressPlan("different", "other", proposal, "peers", "id"), "compare");
  assert.equal(compareProgress("different", "edit", proposal, "id"), "conflict");
  assert.equal(compareProgress("different", "edit", proposal, "proposal"), "write");
  assert.equal(compareProgress("different", "edit", proposal, "other", "proposal"), "write");
});

test("an interrupted installation never uploads the former checkpoint over the incoming one", () => {
  const marker = "install:new:target:peers";
  assert.equal(progressPlan("old", "target", marker, "peers"), "compare");
  assert.equal(compareProgress("old", "new", marker), "conflict");
  assert.equal(progressPlan("new", "target", marker, "peers"), "read");
  assert.equal(progressPlan("new", "later", marker, "peers"), "read");
  assert.equal(progressPlan("offline", "target", marker, "peers"), "compare");
  assert.equal(compareProgress("offline", "new", marker), "conflict");
});
