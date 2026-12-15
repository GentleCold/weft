// A list of edited files; a click shows a file's edits in the viewer.

import { For } from "solid-js";
import type { JSX } from "@solidjs/web";

import type { FileChange } from "../lib/changes";
import { view } from "../state/ui";
import { Delta } from "./Diff";
import { FileIcon, PathLabel } from "./fileicon";

export function ChangeList(props: { sessionId: string; changes: FileChange[] }): JSX.Element {
  return (
    <ul class="changes">
      <For each={props.changes}>
        {(change) => (
          <li>
            <button
              type="button"
              class="change"
              onClick={() => view({ kind: "diff", sessionId: props.sessionId, title: change.path, diffs: change.diffs })}
            >
              <FileIcon path={change.path} />
              <PathLabel path={change.path} />
              <Delta added={change.added} removed={change.removed} />
            </button>
          </li>
        )}
      </For>
    </ul>
  );
}
