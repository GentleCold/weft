// A checkpoint is shared across writers. The receipt describes the last
// acknowledged content, never a local edit that is still waiting to upload.
export function progressPlan(local: string | null, head: string | undefined, receipt: string | null, audience: string) {
  if (!local) return head ? "read" : "idle";
  if (!head) return "write";
  if (!receipt) return "compare";
  const [id, digest, recipients] = receipt.split(".");
  if (id !== head) return digest === local ? "read" : "compare";
  return digest === local && recipients === audience ? "idle" : "write";
}
