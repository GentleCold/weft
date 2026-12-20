import { Show } from "solid-js";

import { inTauri } from "../lib/device";
import { saveDocument, suggestedName } from "../lib/documentSave";
import { saveOnDevice, saveStatus, savingFile } from "../state/download";
import type { LoadedFile } from "../state/files";
import { t } from "../strings";
import { BusyDots, Icon, IconButton } from "./ui";

export function SaveStatus() {
  return <Show when={saveStatus()}>{(message) => (
    <div class="save-status" role="status">
      <Show when={savingFile()}><BusyDots /></Show>
      {message()}
    </div>
  )}</Show>;
}

export function downloadReady(blob: Blob, url: string, name: string) {
  if (inTauri) return void saveOnDevice(progress => saveDocument(blob, name, progress));
  const link = document.createElement("a");
  link.href = url;
  link.download = suggestedName(name);
  link.click();
}

export function Download(props: {
  file: Pick<LoadedFile, "blob" | "url"> | undefined; name: string; cached?: boolean;
}) {
  const label = () => props.cached ? t.viewer.downloadCached : t.viewer.download;
  return <Show when={props.file?.blob}>{(blob) => inTauri
    ? <IconButton icon="download" label={label()} disabled={savingFile()} onClick={() =>
        downloadReady(blob(), props.file?.url ?? "", props.name)} />
    : <a class="icon-btn" href={props.file?.url ?? undefined} download={suggestedName(props.name)}
        title={label()} aria-label={label()}>
        <Icon name="download" />
      </a>
  }</Show>;
}
