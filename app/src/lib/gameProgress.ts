// While sending, retain the verified base as well as the proposed revision.
// Retrying the same write must not turn an unacknowledged edit into its own base.
export function pendingReceipt(
  head: string | null, local: string, audience: string, proposed: string, receipt: string | null, observed?: string,
) {
  const [id, digest, , sending, base] = receipt?.split(".") ?? [];
  let known = observed;
  if (!known && (head === sending || head === id && !sending)) known = digest;
  // Another window may still commit the preceding proposal. Retrying an undo
  // against its old head is a real edit, even when it restores the base digest.
  if (!known && head === id && sending && (local !== base || digest === base)) known = base;
  return [head, local, audience, proposed, known].join(".");
}

// Only a confirmed proposal should wake sibling windows. Staging and rolling
// back a rejected upload must not trigger another attempt in the other window.
export function acknowledged(before: string | null, after: string | null) {
  const [, digest, recipients, proposed] = before?.split(".") ?? [];
  return !!proposed && after === [proposed, digest, recipients].join(".");
}

export function progressPlan(
  local: string | null, head: string | undefined, receipt: string | null, audience: string,
  previous?: string | null, accepted?: string,
) {
  if (!local) return head ? "read" : "idle";
  if (!head) return "write";
  // A download may have stopped on either side of the checkpoint write.
  // A subsequent offline edit must still be compared, never silently replaced.
  if (receipt?.startsWith("install:")) {
    const [, target, before, after] = receipt.split(":");
    return local === after || head === target && local === before ? "read" : "compare";
  }
  const [id, digest, recipients, sending, base] = receipt?.split(".") ?? [];
  // A connection may have closed after commit but before acknowledgement.
  // An undo can even return to the old digest while that write is in flight.
  if (sending) {
    if (head === sending) return digest === local && recipients === audience ? "idle" : "write";
    if (head === id) return "write";
    // A pending rewrap of an unchanged base carries no local edits.
    const clean = accepted === sending || previous === sending || base === digest;
    return digest === local && clean ? "read" : "compare";
  }
  // Older receipts acknowledge an independent device save.
  if (!id || !digest || !recipients) return "compare";
  if (id !== head) return digest === local ? "read" : "compare";
  return digest === local && recipients === audience ? "idle" : "write";
}

// Re-encrypting the same content for new recipients advances the revision
// without competing with an offline edit.
export function compareProgress(
  local: string, remote: string, receipt: string | null, previous?: string | null, accepted?: string,
) {
  if (local === remote) return "read";
  const [id, digest, , sending, base] = receipt?.split(".") ?? [];
  if (sending && sending !== previous && sending !== accepted) {
    return remote === base && (previous === id || digest === base) ? "write" : "conflict";
  }
  return digest === remote ? "write" : "conflict";
}
