const revision = /^[a-f0-9]{32}$/;
const hash = /^[a-f0-9]{64}$/;
const installing = /^install:([a-f0-9]{64}):[a-f0-9]{32}:[a-f0-9]{64}$/;

// Treat old device receipts and damaged records as an unknown base. Only
// the first upload can lack a head, and then it cannot have a base digest.
function receiptFields(raw: string | null) {
  if (!raw || raw.length > 260) return [];
  const fields = raw.split(".");
  const [id, digest, audience, proposed, base] = fields;
  if (!hash.test(digest) || !hash.test(audience)) return [];
  if (fields.length === 3 && revision.test(id)) return fields;
  if (fields.length !== 5 || !revision.test(proposed) || proposed === id) return [];
  if (id === "" && base === "") return fields;
  return revision.test(id) && (!base || hash.test(base)) ? fields : [];
}

// While sending, retain the verified base as well as the proposed revision.
// Retrying the same write must not turn an unacknowledged edit into its own base.
export function pendingReceipt(
  head: string | null, local: string, audience: string, proposed: string, receipt: string | null, observed?: string,
) {
  const [id, digest, , sending, base] = receiptFields(receipt);
  let known = observed;
  if (!known && (head === sending || head === id && !sending)) known = digest;
  // Another window may still commit the preceding proposal. Retrying an undo
  // against its old head is a real edit, even when it restores the base digest.
  if (head === id && sending) known = local !== base || digest === base ? base : undefined;
  return [head, local, audience, proposed, known].join(".");
}

// Only a confirmed proposal should wake sibling windows. Staging and rolling
// back a rejected upload must not trigger another attempt in the other window.
export function acknowledged(before: string | null, after: string | null) {
  const [, digest, recipients, proposed] = receiptFields(before);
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
  const target = receipt && installing.exec(receipt);
  if (target) {
    // The old position could also be an intentional undo after installation.
    return local === target[1] ? "read" : "compare";
  }
  const [id, digest, recipients, sending, base] = receiptFields(receipt);
  // A connection may have closed after commit but before acknowledgement.
  // An undo can even return to the old digest while that write is in flight.
  if (sending) {
    if (head === sending) return digest === local && recipients === audience ? "idle" : "write";
    if (head === id) return "write";
    // A pending rewrap of an unchanged base carries no local edits.
    const clean = accepted === sending || previous === sending || base === digest;
    return digest === local && clean ? "read" : "compare";
  }
  if (!id) return "compare";
  if (id !== head) return digest === local ? "read" : "compare";
  return digest === local && recipients === audience ? "idle" : "write";
}

// Re-encrypting the same content for new recipients advances the revision
// without competing with an offline edit.
export function compareProgress(
  local: string, remote: string, receipt: string | null, previous?: string | null, accepted?: string,
) {
  if (local === remote) return "read";
  const [id, digest, , sending, base] = receiptFields(receipt);
  if (sending && sending !== previous && sending !== accepted) {
    return remote === base && (previous === id || digest === base) ? "write" : "conflict";
  }
  return digest === remote ? "write" : "conflict";
}
