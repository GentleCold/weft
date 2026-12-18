import { createSignal, For, onSettled, Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import { copies, exportArchive, localArchive, NeedKey, recoveryKey, retainedCopies, type Copy } from "../lib/archives";
import { android, inTauri, phone } from "../lib/device";
import { reasonOf } from "../lib/format";
import { backup, CheckInstallation, inspect, revokedMachines } from "../state/backup";
import { saveOnDevice, savingFile } from "../state/download";
import { emptyMachines, hub } from "../state/hub";
import { forgetTransfer, pendingTransfers, recoverTransfer, TransferAbsent } from "../state/projectTransfer";
import { confirm } from "../state/ui";
import { t } from "../strings";
import { Select } from "./pick";
import { Button, Field, Icon, Segmented } from "./ui";

const labels = t.backup;
type Preview = Awaited<ReturnType<typeof inspect>>;

export function Backups(): JSX.Element {
  let picker!: HTMLInputElement;
  const [mode, setMode] = createSignal<"save" | "restore">("save");
  const [needed, setNeeded] = createSignal(false);
  const [recovery, setRecovery] = createSignal("");
  const [secret, setSecret] = createSignal("");
  const [list, setList] = createSignal<Copy[]>([]);
  // A local copy and an imported file must never be active together.
  // Inspect, export and key display always address the same source.
  const [chosen, choose] = createSignal<string | File>();
  const active = () => chosen() ?? list()[0]?.name;
  const imported = () => {
    const source = active();
    return typeof source === "string" ? undefined : source;
  };
  const sourceFile = (source: string | File) => typeof source === "string" ? localArchive(source) : source;
  const [preview, setPreview] = createSignal<Preview>();
  const [from, setFrom] = createSignal("");
  const [root, setRoot] = createSignal("");
  const [to, setTo] = createSignal("");
  const [indexOnly, setIndexOnly] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [status, setStatus] = createSignal("");
  const [error, setError] = createSignal("");
  const [path, setPath] = createSignal("");
  const [progress, setProgress] = createSignal<{ name: string; fraction: number }>();
  const entry = () => preview()?.entries.find((one) => one.space.machine_id === from());
  const reset = () => {
    setNeeded(false);
    setRecovery("");
    setSecret("");
    setPreview(undefined);
    setFrom("");
    setRoot("");
    setTo("");
    setIndexOnly(false);
    setError("");
    setStatus("");
    setPath("");
  };
  const refresh = async () => {
    const items = await copies();
    setList(items);
    if (items.length > retainedCopies) setError(labels.retention);
  };
  onSettled(() => { void refresh().catch((e) => setError(reasonOf(e))); });
  const reveal = async () => {
    if (secret()) return setSecret("");
    const source = active();
    if (!source || !await confirm(labels.keyWarning, labels.revealKey)) return;
    try {
      const key = await recoveryKey(await sourceFile(source));
      if (active() === source && mode() === "restore") setSecret(key);
    } catch {
      setError(labels.unavailable);
    }
  };
  const download = async () => {
    const source = active();
    if (busy() || savingFile() || typeof source !== "string") return;
    setBusy(true);
    setError("");
    setStatus("");
    try {
      if (inTauri && phone) {
        await saveOnDevice((progress) => {
          progress(100);
          return exportArchive(source);
        });
      } else await exportArchive(source);
    } catch (error) {
      setStatus("");
      setError(reasonOf(error));
    } finally {
      setBusy(false);
    }
  };
  const choices = () => emptyMachines().map(({ id, name }) => ({ value: id, label: name }));
  const sources = () => hub.machines.filter((machine) => machine.endpoint);
  const ready = () => hub.status === "online" && sources().length > 0 && sources().every((machine) => machine.online);
  const unavailable = () => busy() || (mode() === "save" && !ready()) || (preview() ? !entry() || !choices().some((c) => c.value === to()) :
    (needed() && !recovery()) || (mode() === "restore" && !active()));
  const report = (name: string, fraction: number) => setProgress({ name, fraction });
  const run = async (event: SubmitEvent) => {
    event.preventDefault();
    if (unavailable()) return;
    const opened = preview();
    const source = entry();
    const only = indexOnly();
    const target = to();
    const previous = revokedMachines().find((m) => m.id === source?.space.machine_id);
    const warning = previous ? labels.replace(previous.name) : "";
    if (opened && !await confirm((only ? labels.indexConfirm : labels.confirm) + warning, labels.restore)) return;
    setBusy(true);
    setStatus("");
    setError("");
    setPath("");
    try {
      if (mode() === "save") {
        if (hub.status !== "online") throw new Error(labels.online);
        const result = await backup(report);
        setPath(result.path);
        setRecovery("");
        setStatus(labels.saved + (result.omitted ? " · " + labels.omitted(result.omitted) : "") + (result.skipped ? " · " + labels.skipped(result.skipped) : ""));
        await refresh();
      } else if (!opened) {
        const file = await sourceFile(active()!);
        const result = await inspect(file, recovery()).catch((error) => {
          if (error instanceof NeedKey) {
            setNeeded(true);
            return;
          }
          throw new Error(labels.damaged);
        });
        if (!result) return;
        setNeeded(false);
        setSecret("");
        setPreview(result);
        setRecovery("");
        setFrom(result.entries[0].space.machine_id);
      } else if (source) {
        if (hub.status !== "online") throw new Error(labels.online);
        await opened.restore(source, target, only, report, previous?.id, root().trim());
        setTo("");
        setIndexOnly(false);
        setStatus(labels.restored);
      }
    } catch (error) {
      if (error instanceof CheckInstallation) setIndexOnly(true);
      setError(reasonOf(error));
    } finally {
      setProgress(undefined);
      setBusy(false);
    }
  };
  return <form class="form backups" onSubmit={run}>
    <div class="settings-heading">
      <h3>{labels.title}</h3>
      <small class="muted">{labels.localCount(list().length, retainedCopies)}</small>
    </div>
    <Segmented label={labels.title} value={mode()} disabled={busy()}
      onChange={(value) => { reset(); choose(undefined); setMode(value); }}
      options={[{ value: "save", label: labels.create }, { value: "restore", label: labels.restore }]} />
    <Show when={mode() === "save"}>
      <div class="backup-sources">
        <strong>{labels.sources}</strong>
        <For each={sources()} keyed={(machine) => machine.id}>{(machine) =>
          <span class={{ "machine-status": true, online: machine().online }}>
            {machine().name}<Show when={!machine().online}> · {t.settings.offline}</Show>
          </span>
        }</For>
      </div>
      <Show when={!ready()}><p class="problem">{sources().length ? labels.wait : t.settings.noMachines}</p></Show>
      <Show when={revokedMachines().length}>
        <p class="muted">{labels.excluded(revokedMachines().map((m) => m.name).join(" · "))}</p>
      </Show>
      <ul class="backup-contents">
        <For each={labels.contents}>{([icon, title, body]) =>
          <li><Icon name={icon} /><span><strong>{title}</strong><span class="muted">{body}</span></span></li>
        }</For>
      </ul>
      <p class="muted">{labels.excludeHint} {labels.hint}</p>
    </Show>
    <Show when={mode() === "restore"}>
      <p class="muted">{labels.restoreHint}</p>
      <Show when={!imported() && list().length}>
        <Field label={labels.local}>
          <Select value={active() as string} disabled={busy()} onChange={(value) => { reset(); choose(value); }}
            options={list().map((item) => ({ value: item.name, label: item.name }))} />
        </Field>
      </Show>
      <div class="backup-import">
        <input ref={picker} type="file" hidden accept={android ? undefined : ".weft"} disabled={busy()}
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            if (file) { reset(); choose(file); }
            event.currentTarget.value = "";
          }} />
        <Show when={imported()}>{(file) => <code role="status">{file().name}</code>}</Show>
        <div class="form-foot">
          <Button kind="secondary" disabled={busy()} onClick={() => picker.click()}>
            <Icon name="openFolder" />{imported() ? labels.changeFile : labels.import}
          </Button>
          <Show when={imported()} fallback={
            <Show when={list().length}>
              <Button disabled={busy() || savingFile()} onClick={download}>
                {inTauri && !phone ? labels.reveal : labels.export}
              </Button>
            </Show>
          }>
            <Button disabled={busy()} onClick={() => { reset(); choose(undefined); }}>
              {list().length ? labels.useLocal : labels.clearFile}
            </Button>
          </Show>
        </div>
      </div>
    </Show>
    <Show when={needed()}>
      <Field label={labels.key} hint={labels.keyHint}>
        <input type="password" disabled={busy()} autocomplete="off" value={recovery()}
          onInput={(event) => setRecovery(event.currentTarget.value.trim())} />
      </Field>
    </Show>
    <Show when={preview()}>{(opened) => <>
      <Field label={labels.from}>
        <Select disabled={busy()} value={from()} onChange={(id) => { setFrom(id); setRoot(""); }} options={opened().entries.map(({ name, space }) =>
          ({ value: space.machine_id, label: name, note: labels.summary(space.projects.length, space.presets.length, space.sessions.length) }))} />
      </Field>
      <Show when={entry()?.skipped}>{(count) => <p class="muted">{labels.skipped(count())}</p>}</Show>
      <Field label={labels.to}>
        <Select disabled={busy()} value={to()} options={choices()} onChange={(id) => { setTo(id); setRoot(""); }} placeholder={labels.choose} />
      </Field>
      <Show when={entry()}>
        <Show when={entry()?.omitted}>{(count) => <p class="muted">{labels.omitted(count())}</p>}</Show>
        <Field label={labels.location} hint={indexOnly() ? labels.retryRoot : labels.freshRoot}>
          <input class="mono" value={root()} required={!indexOnly()} disabled={busy()}
            onInput={(event) => setRoot(event.currentTarget.value)} />
        </Field>
      </Show>
      <label><input type="checkbox" checked={indexOnly()} disabled={busy()}
        onChange={(event) => setIndexOnly(event.currentTarget.checked)} /> {labels.only}</label>
    </>}</Show>
    <Show when={progress()}>{(state) => <div role="status">
      <span>{state().name}</span> <progress max={1} value={state().fraction} />
    </div>}</Show>
    <Show when={status()}><p role="status">{status()}</p></Show>
    <Show when={path()}><pre class="command">{path()}</pre></Show>
    <Show when={error()}><p role="alert" class="problem">{error()}</p></Show>
    <Show when={mode() === "restore" && secret()}>{(key) => <Field label={labels.key} hint={labels.keyWarning}>
      <input class="mono" readonly spellcheck={false} value={key()} onFocus={(event) => event.currentTarget.select()} />
    </Field>}</Show>
    <footer class="form-foot">
      <Show when={preview()}><Button onClick={reset} disabled={busy()}>{t.common.cancel}</Button></Show>
      <Show when={mode() === "restore" && !needed() && active()}>
        <Button disabled={busy()} onClick={reveal}>{secret() ? labels.hideKey : labels.revealKey}</Button>
      </Show>
      <span class="grow" />
      <Button kind="primary" type="submit" disabled={unavailable()}>
        {busy() ? t.settings.waiting : mode() === "save" ? labels.make : preview() ? labels.restore : labels.inspect}
      </Button>
    </footer>
  </form>;
}

export function PendingTransfers(): JSX.Element {
  type Entry = Awaited<ReturnType<typeof pendingTransfers>>[number];
  const [rows, setRows] = createSignal<Entry[]>([]);
  const [error, setError] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  onSettled(() => {
    void pendingTransfers().then(setRows).catch((error) => setError(reasonOf(error)));
  });
  const [targets, setTargets] = createSignal<Record<string, string>>({});
  const missing = (entry: Entry) => "links" in entry ? Array.from(new Map(entry.links
    .filter((link) => !hub.presets.some((preset) => preset.id === link.preset_id))
    .map((link) => [link.preset_id, link])).values()) : [];
  const settle = async (entry: Entry, discard: boolean) => {
    if (busy()) return;
    setBusy(true);
    setError("");
    try {
      if (discard) {
        if (!await confirm(t.project.forgetWarning, t.project.forget)) return;
        forgetTransfer(entry);
      } else if ("space" in entry) {
        const changes = missing(entry).map(({ preset_id }) => [preset_id, targets()[entry.receiver + preset_id]]);
        await recoverTransfer(entry, changes.length ? Object.fromEntries(changes) : undefined);
      }
      setRows((list) => list.filter((row) => row !== entry));
    } catch (error) {
      if (error instanceof TransferAbsent) setRows((list) => list.filter((row) => row !== entry));
      setError(reasonOf(error));
    } finally {
      setBusy(false);
    }
  };
  return <>
    <Show when={rows().length}><strong>{t.project.pending}</strong></Show>
    <For each={rows()}>{(entry) => (
      <div class="form">
        <Show when={"space" in entry && entry.space}
          fallback={"unreadable" in entry && <span class="problem">
            {entry.location ? t.project.incompleteReceipt : t.project.unreadableReceipt}
            {" "}<code>{entry.location || entry.unreadable.slice(-6)}</code>
          </span>}>
          {(space) => <>
            <span>{hub.machines.find((m) => m.id === space().machine_id)?.name} · {space().projects[0].name}</span>
            <Show when={space().thread_only}>
              <span>{space().sessions[0].title || t.side.untitled} · {space().sessions[0].id.slice(-6)}</span>
            </Show>
            <code>{space().projects[0].cwd}</code>
            <For each={missing(entry)} keyed={(link) => link.preset_id}>{(link) => {
              const key = () => ("receiver" in entry ? entry.receiver : "") + link().preset_id;
              const choices = () => hub.presets.filter((preset) => preset.machine_id === space().machine_id && preset.cli === link().cli);
              return <Field label={t.project.remap(t.cli[link().cli], link().preset_id.slice(-6))} hint={t.project.sameHome}>
                <Select value={targets()[key()] ?? ""} placeholder={choices().length ? t.session.preset : t.project.newPreset}
                  options={choices().map((b) => ({ label: t.cli[b.cli], value: b.id, note: b.env_id ? b.id.slice(-6) : t.settings.machineDefault }))}
                  onChange={(value) => setTargets((old) => ({ ...old, [key()]: value }))} />
              </Field>;
            }}</For>
          </>}
        </Show>
        <div class="form-foot">
          <Button disabled={busy()} onClick={() => void settle(entry, true)}>{t.project.forget}</Button>
          <Show when={"space" in entry}>
            <Button disabled={busy() || "receiver" in entry && missing(entry).some((link) =>
              !targets()[entry.receiver + link.preset_id])} onClick={() => void settle(entry, false)}>{t.project.register}</Button>
          </Show>
        </div>
      </div>
    )}</For>
    <Show when={error()}><p class="problem" role="alert">{error()}</p></Show>
  </>;
}
