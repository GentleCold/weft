// The panel's tab for what a CLI loads besides its built-in tools: its
// plugins, its skills, the commands written for it and its MCP servers,
// which can be looked for by name, read, and where the CLI can, switched.

import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import { reasonOf } from "../lib/format";
import { createLoad } from "../lib/load";
import type { Extension } from "../proto";
import { content, extensions, extensionVersion, reachable, refreshContext, setExtension } from "../state/sessions";
import { extensionKind, setExtensionKind, view } from "../state/ui";
import { t } from "../strings";
import { Icon } from "./ui";

const KINDS = ["plugin", "skill", "command", "mcp"] as const;

export function Extensions(props: { sessionId: string }): JSX.Element {
  const listing = createLoad(() => extensions(props.sessionId), { clearOnError: true });
  const list = () => listing.data()?.extensions;
  const partial = () => !!listing.data()?.plugins_unavailable;
  const [failure, setFailure] = createSignal("");
  const problem = () => listing.problem() || failure();
  const switching = () => content.views[props.sessionId]?.switchingExtension;
  const pending = () => !!switching() || listing.busy();
  const [sought, setSought] = createSignal("");
  createEffect(() => extensionVersion(props.sessionId), listing.reload);
  const flip = async (extension: Extension, local?: string) => {
    if (pending() || !reachable(props.sessionId)) return;
    setFailure("");
    try {
      await setExtension(props.sessionId, local ?? extension.id, local ? true : !extension.enabled);
    } catch (error) {
      setFailure(reasonOf(error));
    }
  };
  const index = createMemo(() => (list() ?? []).map((item) => ({
    item, text: `${item.name} ${item.source} ${item.description}`.toLowerCase(),
  })));
  const groups = createMemo(() => {
    const result: Record<Extension["kind"], Extension[]> = { plugin: [], skill: [], command: [], mcp: [] };
    const words = sought().trim().toLowerCase().split(/\s+/);
    for (const { item, text } of index()) {
      if (words.every((word) => text.includes(word))) result[item.kind].push(item);
    }
    return result;
  });
  /** The kinds with a heading: while something is looked for, those that
   *  hold it; otherwise plugins and skills, and commands and MCP servers
   *  where the CLI has any. */
  const missingPlugins = () => partial() && !groups().plugin.length;
  const shown = () => {
    const selected = extensionKind();
    if (selected) return selected === "plugin" && missingPlugins() ? [] : [selected];
    return KINDS.filter((kind) => {
      if (kind === "plugin" && missingPlugins()) return false;
      if (sought().trim() || kind === "command" || kind === "mcp") return groups()[kind].length > 0;
      return true;
    });
  };
  return (
    <Show when={list()} fallback={
      <>
        <p class={{ hint: true, problem: !!problem() }}>{problem() || t.chat.loading}</p>
        <Show when={listing.problem()}>
          <button type="button" class="row-line" onClick={listing.reload}>{t.viewer.reload}</button>
        </Show>
      </>
    }>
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
      <Show when={partial()}>
        <p class="hint" role="status">
          {t.panel.pluginsUnavailable}{" "}
          <Show when={extensionKind() === "plugin" && missingPlugins()}>
            <button type="button" class="link" onClick={() => setExtensionKind(undefined)}>
              {t.panel.showExtensions}
            </button>{" "}
          </Show>
          <button type="button" class="link" disabled={pending()} onClick={() => refreshContext(props.sessionId)}>
            {t.viewer.reload}
          </button>
        </p>
      </Show>
      <Show when={problem()}>
        <p class="hint problem">{problem()}</p>
      </Show>
      <Show when={sought().trim() && shown().length === 0 && !partial()}>
        <p class="hint">{t.panel.noMatch}</p>
      </Show>
      <For each={shown()}>
        {(kind) => (
          <>
            <h3 class="panel-title">
              {t.panel.extensionKinds[kind]} · {groups()[kind].length}
              <Show when={extensionKind()}>
                <button type="button" class="link" onClick={() => setExtensionKind(undefined)}>
                  {t.panel.showExtensions}
                </button>
              </Show>
            </h3>
            <ul class="extensions">
              <For
                each={groups()[kind]}
                keyed={(extension) => extension.id}
                fallback={<p class="hint">{t.panel.none}</p>}
              >
                {(extension) => (
                  <li class={{ off: !extension().enabled || !!extension().disabled_by_cli }}>
                    <div class="extension-head">
                      <Name extension={extension()} sessionId={props.sessionId} />
                      {/* Where it comes from, unless that is its own name. */}
                      <Show when={extension().source && extension().source !== extension().name}>
                        <span class="extension-source">
                          {extension().source === "shared" ? t.panel.shared : extension().source === "user"
                            ? t.panel.userScope : extension().source === "project" ? t.panel.projectScope : extension().source}
                        </span>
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
                          aria-busy={switching() === extension().id ? "true" : undefined}
                          disabled={!reachable(props.sessionId)}
                          aria-disabled={pending() || !reachable(props.sessionId) ? "true" : undefined}
                          onClick={() => flip(extension())}
                        >
                          <i />
                        </button>
                      </Show>
                    </div>
                    <Show when={extension().disabled_by_cli}>
                      {(id) => <p class="muted">{t.panel.localOff} <button type="button" class="link"
                        disabled={pending() || !reachable(props.sessionId)}
                        onClick={() => flip(extension(), id())}>{t.panel.localOn}</button></p>}
                    </Show>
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
