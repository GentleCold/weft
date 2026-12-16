import { codeQuote } from "../lib/source";
import { insertText } from "../state/attachments";
import { closeThreadPanel } from "../state/thread";
import { showPane } from "../state/ui";
import { t } from "../strings";

// Append to the draft, even if another selection remains in the composer.
// A quoted selection or a file name must not grant a thread reference.
export function organize(id: string, source: string | ReadonlySet<string>) {
  const prompt = typeof source === "string"
    ? t.thread.organizeText + "\n\n" + codeQuote(source)
    : t.thread.organizeSources + "\n\n" + codeQuote(JSON.stringify([...source], null, 2));
  if (!insertText(id, prompt + "\n\n", "end")) return false;
  closeThreadPanel(id);
  showPane(id);
  return true;
}
