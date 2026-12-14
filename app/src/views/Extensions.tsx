// The panel's tab for what a CLI loads besides its built-in tools: its
// plugins, its skills, the commands written for it and its MCP servers,
// which can be looked for by name, read, and where the CLI can, switched.

import { createSignal, For, onSettled, Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import type { Extension } from "../proto";
import { invalidateExtensions, query } from "../state/sessions";
import { view } from "../state/ui";
import { t } from "../strings";
import { Icon } from "./ui";

const KINDS = ["plugin", "skill", "command", "mcp"] as const;

export function Extensions(props: { sessionId: string }): JSX.Element {
  const [list, setList] = createSignal<Extension[]>();
  const [problem, setProblem] = createSignal("");
  const [switching, setSwitching] = createSignal("");
  const [sought, setSought] = createSignal("");
  const take = (reply: Promise<{ extensions: Extension[] }>) =>
    reply
      .then((answer) => setList(answer.extensions))
      .catch((error: Error) => setProblem(error.message))
      .finally(() => setSwitching(""));
  onSettled(() => {
    take(query(props.sessionId, { kind: "extensions" }, "extensions"));
  });
  const flip = (extension: Extension) => {
    setSwitching(extension.id);
    setProblem("");
    take(
      query(props.sessionId, { kind: "set_extension", id: extension.id, enabled: !extension.enabled }, "extensions")
        .then((answer) => { invalidateExtensions(); return answer; }),
    );
  };
  /** Whether the extension holds every word that is looked for, in its
   *  name, where it comes from or what it says of itself. */
  const fits = (extension: Extension) => {
    const text = `${extension.name} ${extension.source} ${extension.description}`.toLowerCase();
    return sought()
      .toLowerCase()
      .split(/\s+/)
      .every((word) => text.includes(word));
  };
  const group = (kind: Extension["kind"]) =>
    (list() ?? []).filter((extension) => extension.kind === kind && fits(extension));
  /** The kinds with a heading: while something is looked for, those that
   *  hold it; otherwise plugins and skills, and commands and MCP servers
   *  where the CLI has any. */
  const shown = () =>
    KINDS.filter((kind) =>
      sought().trim() || kind === "command" || kind === "mcp" ? group(kind).length > 0 : true,
    );
  return (
    <Show when={list()} fallback={<p class={{ hint: true, problem: !!problem() }}>{problem() || t.chat.loading}</p>}>
      <label class="search-field panel-filter">
        <Icon name="search" />
        <input
          type="search"
          value={sought()}
          placeholder={t.panel.filterExtensions}
          aria-label={t.panel.filterExtensions}
          spellcheck={false}
          autocomplete="off"
          onInput={(event) => setSought(event.currentTarget.value)}
        />
      </label>
      <Show when={problem()}>
        <p class="hint problem">{problem()}</p>
      </Show>
      <Show when={sought().trim() && shown().length === 0}>
        <p class="hint">{t.panel.noMatch}</p>
      </Show>
      <For each={shown()}>
        {(kind) => (
          <>
            <h3 class="panel-title">
              {t.panel.extensionKinds[kind]} · {group(kind).length}
            </h3>
            <ul class="extensions">
              <For
                each={group(kind)}
                keyed={(extension) => extension.id}
                fallback={<p class="hint">{t.panel.none}</p>}
              >
                {(extension) => (
                  <li class={{ off: !extension().enabled }}>
                    <div class="extension-head">
                      <Name extension={extension()} sessionId={props.sessionId} />
                      {/* Where it comes from, unless that is its own name. */}
                      <Show when={extension().source && extension().source !== extension().name}>
                        <span class="extension-source">{extension().source === "shared" ? t.panel.shared : extension().source}</span>
                      </Show>
                      <Show
                        when={extension().switchable}
                        fallback={
                          <Show when={!extension().enabled}>
                            <span class="muted">{t.panel.off}</span>
                          </Show>
                        }
                      >
                        <button
                          type="button"
                          role="switch"
                          class={{ switch: true, on: extension().enabled }}
                          aria-checked={extension().enabled ? "true" : "false"}
                          aria-label={extension().name}
                          disabled={switching() !== ""}
                          onClick={() => flip(extension())}
                        >
                          <i />
                        </button>
                      </Show>
                    </div>
                    <Show when={extension().description}>
                      <p class="muted">{extension().description}</p>
                    </Show>
                  </li>
                )}
              </For>
            </ul>
          </>
        )}
      </For>
    </Show>
  );
}

/** An extension's name. Where the extension has a file that says what it
 *  is, a click reads it. */
function Name(props: { extension: Extension; sessionId: string }): JSX.Element {
  return (
    <Show when={props.extension.path} fallback={<strong title={props.extension.name}>{props.extension.name}</strong>}>
      {(path) => (
        <button
          type="button"
          class="extension-name"
          title={t.panel.readExtension(props.extension.name)}
          onClick={() => view({ kind: "file", sessionId: props.sessionId, path: path() })}
        >
          <strong>{props.extension.name}</strong>
        </button>
      )}
    </Show>
  );
}
