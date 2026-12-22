// Installed versions, bundled licenses and updates.

import { createSignal, For, onSettled, Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import { android, inTauri, ios, phone } from "../lib/device";
import { reasonOf } from "../lib/format";
import { createLoad } from "../lib/load";
import { openExternal } from "../lib/web";
import { install, releases } from "../lib/update";
import { readyToRestart } from "../state/sessions";
import { hasUnfinishedWork } from "../state/ui";
import { appUpdate, checkClient, checkedVersion, eligible, ownVersion } from "../state/update";
import { t } from "../strings";
import { Select } from "./pick";
import { Button, CopyMessage, Icon, IconButton } from "./ui";

// Checks and downloads outlive the settings panel that started them.
const [checking, setChecking] = createSignal(false);
const [download, setDownload] = createSignal<{ version: string; percent: number }>();
const [checkFailed, setCheckFailed] = createSignal(false);
const [failure, setFailure] = createSignal<{ version: string; text: string }>();
const problem = () => failure()?.text || (checkFailed() ? t.update.checkFailed : "");
const [hint, setHint] = createSignal<{ version: string; text: string }>();
const busy = () => checking() || !!download();
let pending = false;

async function refresh() {
  if (pending || !inTauri) return;
  pending = true;
  setChecking(true);
  setCheckFailed(false);
  try {
    const confirmed = await checkClient();
    setFailure((previous) => previous?.version === confirmed ? previous : undefined);
  } catch {
    setFailure(undefined);
    setCheckFailed(true);
  } finally {
    setChecking(false);
    pending = false;
  }
}

function ready(version: string) {
  if (!eligible(version)) throw new Error(t.update.stale);
  if (hasUnfinishedWork(true)) throw new Error(t.update.unfinished);
  if (!readyToRestart()) throw new Error(t.update.writing);
}

async function update(version: string) {
  if (pending) return;
  pending = true;
  setFailure(undefined);
  setCheckFailed(false);
  setHint(undefined);
  try {
    ready(version);
    const progress = (share: number) => setDownload({ version, percent: Math.round(share * 100) });
    progress(0);
    const result = await install(version, progress, () => ready(version));
    if (result === "missing") setFailure({ version, text: t.update.nothing });
    else if (android) {
      setHint({ version, text: result === "permission" ? t.update.permission : t.update.confirmAndroid });
    }
  } catch (error) {
    setFailure({ version, text: t.update.failed(version, reasonOf(error)) });
  } finally {
    setDownload(undefined);
    pending = false;
  }
}

export function AppUpdate(props: { mismatch?: boolean }): JSX.Element {
  const offer = () => download()?.version ?? appUpdate();
  const latest = () => openExternal(releases + "/latest");
  const selected = (version: string) => openExternal(releases + "/tag/v" + version);
  return <Show when={props.mismatch || (inTauri && (offer() || problem() || checking() || checkedVersion()))}>
    <div class="app-update">
      <Show when={offer()}>{(version) => <>
        <div class="settings-heading">
          <strong role="status">{t.update.available(version())}</strong>
          <Button kind="primary" disabled={busy()}
            onClick={() => ios ? selected(version()) : update(version())}>
            {download() ? t.update.fetching(download()!.percent)
              : ios ? t.update.page : android ? t.update.installAndroid : t.update.install}
          </Button>
        </div>
        <Show when={phone}>
          <p class="muted" role="status">
            {ios ? t.update.signHint : hint()?.version === version() ? hint()?.text : t.update.downloadHint}
            <Show when={android}>{" "}
              <button type="button" class="link" onClick={() => selected(version())}>{t.update.packagePage}</button>
              {t.update.verifyPackage}
            </Show>
          </p>
        </Show>
      </>}</Show>
      <Show when={checking() || (checkedVersion() && !offer() && !problem())}>
        <p class="muted" role="status">{checking() ? t.update.checking : t.settings.current}</p>
      </Show>
      <Show when={props.mismatch && !offer() && !problem()}>
        <Button kind="primary" onClick={latest}>{t.update.latest}</Button>
      </Show>
      <Show when={problem()}>
        <div class="form-foot">
          <p class="problem" role="alert">{problem()}</p>
          <Button onClick={latest}>{t.update.latest}</Button>
          <Show when={failure()}>
            <IconButton icon="close" label={t.common.close} onClick={() => setFailure(undefined)} />
          </Show>
        </div>
      </Show>
    </div>
  </Show>;
}

/** Available offline, including before a client has a Hub. */
export function VersionInfo(props: { hubVersion?: string }): JSX.Element {
  const [licenses, setLicenses] = createSignal(false);
  onSettled(() => {
    if (props.hubVersion !== undefined) void refresh();
  });
  return <>
    <div class="settings-versions">
      <Show when={props.hubVersion !== undefined}><h3>{t.settings.updates}</h3></Show>
      <Show when={inTauri}>
        <span>
          <Icon name={phone ? "phone" : "client"} />{t.settings.client}
          <IconButton icon="refresh" label={t.settings.check} disabled={busy()} onClick={refresh} />
          <code>{ownVersion() || "—"}</code>
        </span>
      </Show>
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
