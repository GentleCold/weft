// A checkpoint is shared across writers. The receipt describes the last
// acknowledged content, never a local edit that is still waiting to upload.
export function progressPlan(local: string | null, head: string | undefined, receipt: string | null, audience: string) {
  if (!local) return head ? "read" : "idle";
  if (!head) return "write";
  // Older receipts acknowledge an independent device save, not a common base.
  const [id, digest, recipients] = receipt?.split(".") ?? [];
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
