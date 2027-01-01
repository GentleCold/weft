import assert from "node:assert/strict";
import { test } from "node:test";

import { acknowledged, compareProgress, pendingReceipt, progressPlan } from "../src/lib/gameProgress.ts";

const id = "1".repeat(32), next = "2".repeat(32), proposalId = "3".repeat(32), retryId = "4".repeat(32);
const rewrap = "5".repeat(32), undoId = "6".repeat(32), other = "7".repeat(32), later = "8".repeat(32);
const saved = "a".repeat(64), edit = "b".repeat(64), revised = "c".repeat(64), changed = "d".repeat(64);
const peers = "e".repeat(64), more = "f".repeat(64);
const receipt = [id, saved, peers].join(".");

test("unrecognized receipts cannot authorize a replacement, even when the head matches", () => {
  const sending = pendingReceipt(id, edit, peers, next, receipt);
  const install = ["install", saved, id, peers].join(":");
  for (const raw of [
    receipt + ".extra", receipt.slice(1), receipt.replace(saved, "bad"), receipt.replace(peers, "z".repeat(64)),
    sending.slice(0, -1), sending.replace(next, "bad"), sending + ".extra", sending.slice(32),
    install.slice(0, -1), install + ":extra", install.replace(id, "bad"),
  ]) {
    assert.equal(progressPlan(saved, id, raw, peers), "compare");
    assert.equal(compareProgress(edit, saved, raw), "conflict");
    assert.equal(pendingReceipt(id, edit, peers, next, raw), [id, edit, peers, next, ""].join("."));
  }
});

test("only a confirmed upload wakes sibling windows to clear a resolved conflict", () => {
  const pending = pendingReceipt(id, edit, peers, next, receipt);
  assert.equal(acknowledged(receipt, pending), false);
  assert.equal(acknowledged(pending, receipt), false);
  assert.equal(acknowledged(pending, [next, edit, peers].join(".")), true);
  assert.equal(acknowledged(pending, [next, saved, peers].join(".")), false);
});

test("a shared checkpoint follows the latest accepted move without an upload echo", () => {
  assert.equal(progressPlan(null, undefined, null, peers), "idle");
  assert.equal(progressPlan(null, next, null, peers), "read");
  assert.equal(progressPlan(saved, next, receipt, peers), "read");
  assert.equal(progressPlan(saved, id, receipt, peers), "idle");
  assert.equal(progressPlan(saved, id, receipt, more), "write");
  assert.equal(progressPlan(saved, next, receipt, more), "read");
});

test("unpublished edits only advance their own base, even after an offline change of device", () => {
  assert.equal(progressPlan(changed, undefined, null, peers), "write");
  assert.equal(progressPlan(changed, id, receipt, peers), "write");
  assert.equal(progressPlan(changed, other, receipt, peers), "compare");
  assert.equal(progressPlan(changed, id, null, peers), "compare");
});

test("a different independent device save needs a decision even if that device had fully synced", () => {
  const independent = "a".repeat(96);
  assert.equal(progressPlan(edit, next, independent, peers), "compare");
  assert.equal(compareProgress(edit, saved, independent), "conflict");
  assert.equal(compareProgress(edit, edit, independent), "read");
});

test("an audience-only revision is safe to advance without discarding unsent progress", () => {
  assert.equal(compareProgress(edit, saved, receipt), "write");
  assert.equal(compareProgress(edit, edit, receipt), "read");
  assert.equal(compareProgress(edit, changed, receipt), "conflict");
});

test("losing an acknowledgement cannot make an offline undo look clean", () => {
  const sending = pendingReceipt(id, edit, peers, next, receipt);
  assert.equal(progressPlan(saved, next, sending, peers), "write");
  assert.equal(progressPlan(edit, next, sending, peers), "idle");
  assert.equal(progressPlan(edit, id, sending, peers), "write");
  assert.equal(progressPlan(saved, other, sending, peers), "compare");
  assert.equal(progressPlan(edit, other, sending, peers, next), "read");
  assert.equal(progressPlan(edit, later, sending, peers, other, next), "read");
  assert.equal(progressPlan(saved, later, sending, peers, other, next), "compare");
  assert.equal(progressPlan(edit, later, sending, peers, other, id), "compare");
  assert.equal(progressPlan(saved, other, sending, peers, next), "compare");
  assert.equal(progressPlan(saved, next, pendingReceipt(null, edit, peers, next, null), peers), "write");
});

test("re-encrypting the verified base can race a disconnected upload and retry", () => {
  const first = pendingReceipt(id, edit, peers, proposalId, receipt);
  const retry = pendingReceipt(id, revised, peers, retryId, first);
  assert.equal(progressPlan(revised, other, retry, more, id), "compare");
  assert.equal(compareProgress(revised, saved, retry, id), "write");
  assert.equal(compareProgress(revised, changed, retry, id), "conflict");
  assert.equal(compareProgress(revised, saved, retry, retryId), "conflict");
  const accepted = pendingReceipt(retryId, changed, more, next, retry);
  assert.equal(compareProgress(changed, revised, accepted, retryId), "write");
  const advanced = pendingReceipt(other, changed, more, next, retry, saved);
  assert.equal(compareProgress(changed, saved, advanced, other), "write");
});

test("an interrupted rewrap stays clean when another player advances", () => {
  const sending = pendingReceipt(id, saved, more, rewrap, receipt);
  assert.equal(progressPlan(saved, id, sending, more), "write");
  assert.equal(progressPlan(saved, other, sending, more, id), "read");
  assert.equal(progressPlan(edit, other, sending, more, id), "compare");
  assert.equal(compareProgress(edit, saved, sending, other), "write");
  assert.equal(compareProgress(edit, changed, sending, other), "conflict");
});

test("a second window cannot turn an in-flight undo into a clean rewrap", () => {
  const move = pendingReceipt(id, edit, peers, proposalId, receipt);
  const undo = pendingReceipt(id, saved, peers, undoId, move);
  const retry = pendingReceipt(id, saved, peers, retryId, undo);
  const observed = pendingReceipt(id, saved, peers, undoId, move, saved);
  const rechecked = pendingReceipt(id, saved, peers, retryId, observed, saved);
  for (const mark of [undo, retry, observed, rechecked]) {
    assert.equal(progressPlan(saved, proposalId, mark, peers, id), "compare");
    assert.equal(compareProgress(saved, edit, mark, id), "conflict");
  }
});

test("an independent edit matching an uncommitted proposal is not an acknowledged base", () => {
  const proposal = pendingReceipt(id, edit, peers, proposalId, receipt);
  assert.equal(progressPlan(changed, other, proposal, peers, id), "compare");
  assert.equal(compareProgress(changed, edit, proposal, id), "conflict");
  assert.equal(compareProgress(changed, edit, proposal, proposalId), "write");
  assert.equal(compareProgress(changed, edit, proposal, other, proposalId), "write");
});

test("an interrupted installation never uploads the former checkpoint over the incoming one", () => {
  const marker = ["install", changed, id, peers].join(":");
  assert.equal(progressPlan(saved, id, marker, peers), "compare");
  assert.equal(compareProgress(saved, changed, marker), "conflict");
  assert.equal(progressPlan(changed, id, marker, peers), "read");
  assert.equal(progressPlan(changed, later, marker, peers), "read");
  assert.equal(progressPlan(revised, id, marker, peers), "compare");
  assert.equal(compareProgress(revised, changed, marker), "conflict");
});
