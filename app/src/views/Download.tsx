import { Show } from "solid-js";

import { inTauri, phone } from "../lib/device";
import { saveDocument, suggestedName } from "../lib/documentSave";
import { saveOnDevice, saveStatus, savingFile } from "../state/download";
import type { LoadedFile } from "../state/files";
import { t } from "../strings";
import { BusyDots, Icon, IconButton } from "./ui";

const mobile = inTauri && phone;

export function SaveStatus() {
  return <Show when={saveStatus()}>{(message) => (
    <div class="save-status" role="status">
      <Show when={savingFile()}><BusyDots /></Show>
      {message()}
    </div>
  )}</Show>;
}

export function Download(props: { file: Pick<LoadedFile, "blob" | "url"> | undefined; name: string }) {
  return <Show when={props.file?.blob}>{(blob) => mobile
    ? <IconButton icon="download" label={t.viewer.download} disabled={savingFile()} onClick={() => {
        const file = blob(), name = props.name;
        void saveOnDevice((progress) => saveDocument(file, name, progress));
      }} />
    : <a class="icon-btn" href={props.file?.url ?? undefined} download={suggestedName(props.name)}
        title={t.viewer.download} aria-label={t.viewer.download}>
        <Icon name="download" />
      </a>
  }</Show>;
}
