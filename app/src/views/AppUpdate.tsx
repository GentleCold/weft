// Installed versions, bundled licenses and updates.

import { createSignal, For, Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import { ios, phone } from "../lib/device";
import { reasonOf } from "../lib/format";
import { createLoad } from "../lib/load";
import { openExternal } from "../lib/web";
import { install, updates } from "../lib/update";
import { readyToRestart } from "../state/sessions";
import { hasUnfinishedWork } from "../state/ui";
import { appUpdate, ownVersion } from "../state/update";
import { t } from "../strings";
import { Select } from "./pick";
import { Button, CopyMessage, Icon } from "./ui";

// Downloads outlive the settings panel that started them.
const [fetched, setFetched] = createSignal<number | null>(null);
const [problem, setProblem] = createSignal("");

/** Shows while this app is older than the newest release it knows of. The
 *  desktop app replaces itself and starts again; a phone downloads the
 *  package for the system to install. When that fails, the release's page
 *  is one step away. */
export function AppUpdate(): JSX.Element {
  const update = async (version: string) => {
    if (fetched() !== null) return;
    if (hasUnfinishedWork(true)) return setProblem(t.update.unfinished);
    if (!readyToRestart()) return setProblem(t.update.writing);
    setProblem("");
    setFetched(0);
    try {
      const installed = await install(version, setFetched, () => {
        if (hasUnfinishedWork(true)) throw new Error(t.update.unfinished);
        if (!readyToRestart()) throw new Error(t.update.writing);
      });
      if (!installed) setProblem(t.update.nothing);
    } catch (error) {
      setProblem(t.update.failed(reasonOf(error)));
    }
    setFetched(null);
  };
  return (
    <Show when={appUpdate()}>
      {(release) => (
        <div class="app-update">
          <div class="settings-heading">
            <strong>{t.update.available(release().version)}</strong>
            <Show
              when={updates === "self"}
              fallback={
                <Button kind="primary" onClick={() => openExternal(ios ? release().page : release().apk)}>
                  {ios ? t.update.page : t.update.download}
                </Button>
              }
            >
              <Button kind="primary" onClick={() => update(release().version)} disabled={fetched() !== null}>
                {fetched() === null ? t.update.install : t.update.fetching(Math.round((fetched() ?? 0) * 100))}
              </Button>
            </Show>
          </div>
          <Show when={updates === "package"}>
            <p class="muted">{ios ? t.update.signHint : t.update.downloadHint}{" "}
              <Show when={!ios}>
                <button class="link" type="button" onClick={() => openExternal(release().page)}>{t.update.page}</button>
              </Show>
            </p>
          </Show>
          <Show when={problem()}>
            {(text) => (
              <div class="form-foot">
                <p class="problem">{text()}</p>
                <span class="grow" />
                <Button onClick={() => openExternal(release().page)}>{t.update.page}</Button>
              </div>
            )}
          </Show>
        </div>
      )}
    </Show>
  );
}

/** Available offline, including before a client has a Hub. */
export function VersionInfo(props: { hubVersion?: string }): JSX.Element {
  const [licenses, setLicenses] = createSignal(false);
  return <>
    <div class="settings-versions">
      <Show when={props.hubVersion !== undefined}><h3>{t.settings.updates}</h3></Show>
      <Show when={ownVersion()}>{(version) =>
        <span><Icon name={phone ? "phone" : "client"} />{t.settings.client} <code>{version()}</code></span>
      }</Show>
      <Show when={props.hubVersion}>{(version) =>
        <span><Icon name="shuttle" />{t.settings.cloudHub} <code>{version()}</code></span>
      }</Show>
      {import.meta.env.PROD && <button type="button" class="link" aria-expanded={licenses() ? "true" : "false"}
        onClick={() => setLicenses((open) => !open)}>{t.settings.licenses}</button>}
    </div>
    <Show when={licenses()}><Licenses /></Show>
  </>;
}

function Licenses(): JSX.Element {
  const choices = [
    { value: "WEFT-LICENSE.txt", label: "Weft" },
    { value: "THIRD-PARTY-NOTICES.md", label: t.settings.webLicenses },
  ];
  if (import.meta.env.VITE_NATIVE_NOTICES) {
    choices.push({ value: "NATIVE-NOTICES.txt", label: t.settings.nativeLicenses });
  }
  const [file, setFile] = createSignal(choices[0].value);
  return <div class="licenses">
    <Select small label={t.settings.licenseFile} value={file()} options={choices} onChange={setFile} />
    <Show when={file()} keyed>{(name) => {
      const load = createLoad(async (_, signal) => {
        const response = await fetch("./" + name, { signal });
        if (!response.ok) throw new Error(t.settings.licenseUnavailable);
        // A release can carry 20,000 lines. Give the browser independent
        // layout blocks while keeping the whole text available for copying.
        const text = await response.text();
        const blocks: string[] = [];
        for (let at = 0; at < text.length;) {
          const end = text.indexOf("\n", at + 8192) + 1 || text.length;
          blocks.push(text.slice(at, end));
          at = end;
        }
        return blocks;
      }, { active: () => true });
      return <Show when={load.data()} fallback={
        <span role="status">{load.problem() ? t.settings.licenseUnavailable : t.chat.loading}</span>
      }>{(blocks) => <>
        <CopyMessage compact text={() => blocks().join("")} />
        <pre tabindex="0" aria-label={name} onKeyDown={(event) => {
          if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
            (event.key !== "Home" && event.key !== "End")) return;
          // Jump directly to the laid-out end. A smooth scroll would stop
          // at an estimate while the intervening blocks change height.
          event.preventDefault();
          const pane = event.currentTarget;
          pane.scrollTop = event.key === "Home" ? 0 : pane.scrollHeight;
        }}>
          <For each={blocks()}>{(block) => <span>{block}</span>}</For>
        </pre>
      </>}</Show>;
    }}</Show>
  </div>;
}
