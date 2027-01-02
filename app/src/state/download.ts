// The native document picker is shared by attachments and backup exports.
// Its result stays visible if the user switches tabs during a transfer.
import { createSignal } from "solid-js";
import { inTauri } from "../lib/device";
import { saveDocument } from "../lib/documentSave";
import { t } from "../strings";

const [saveStatus, report] = createSignal("");
const [savingFile, setBusy] = createSignal(false);
export { saveStatus, savingFile };
let active = false;
let timer = 0;

export function reportInterruptedSave() {
  if (active) return;
  window.clearTimeout(timer);
  report(t.viewer.unverified);
  timer = window.setTimeout(() => report(""), 4500);
}

export async function saveOnDevice(save: (progress: (percent: number) => void) => Promise<boolean | null | void>) {
  if (active) return;
  active = true;
  window.clearTimeout(timer);
  setBusy(true);
  const labels = t.viewer;
  report(labels.preparing(0));
  let unlisten: (() => void) | undefined;
  let picking = false;
  try {
    if (inTauri) {
      const { listen } = await import("@tauri-apps/api/event");
      unlisten = await listen("weft-document-writing", () => {
        if (picking) report(labels.writing);
      }).catch(() => undefined);
    }
    const saved = await save((n) => {
      picking = n === 100;
      report(picking ? labels.destination : labels.preparing(n));
    });
    report(saved ? labels.saved : labels.notSaved);
  } catch {
    report(labels.saveFailed);
  } finally {
    picking = false;
    active = false;
    setBusy(false);
    timer = window.setTimeout(() => report(""), 4500);
    if (unlisten) void Promise.resolve(unlisten()).catch(() => {});
  }
}

export function saveArtifact(filename: string, render: () => Promise<Blob>) {
  return saveOnDevice(async progress => {
    const blob = await render();
    if (inTauri) return saveDocument(blob, filename, progress);
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = filename;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(link.href), 30000);
    return true;
  });
}
