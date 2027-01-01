// A receipt binds the revision, content digest and audience. While sending,
// it also carries the proposed ID so reconnects can recover a lost reply.
export function progressPlan(
  local: string | null, head: string | undefined, receipt: string | null, audience: string, previous?: string | null,
) {
  if (!local) return head ? "read" : "idle";
  if (!head) return "write";
  const [id, digest, recipients, sending] = receipt?.split(".") ?? [];
  // A connection may have closed after commit but before acknowledgement.
  // An undo can even return to the old digest while that write is in flight.
  if (sending) {
    if (head === sending) return digest === local && recipients === audience ? "idle" : "write";
    if (previous === sending && digest === local) return "read";
    return head === id ? "write" : "compare";
  }
  // Older receipts acknowledge an independent device save.
  if (!id || !digest || !recipients) return "compare";
  if (id !== head) return digest === local ? "read" : "compare";
  return digest === local && recipients === audience ? "idle" : "write";
}

// Re-encrypting the same content for new recipients advances the revision
// without competing with an offline edit.
export function compareProgress(local: string, remote: string, receipt: string | null) {
  if (local === remote) return "read";
  return receipt?.split(".")[1] === remote ? "write" : "conflict";
}
