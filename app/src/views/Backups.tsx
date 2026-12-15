import { createSignal, For, onSettled, Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import { copies, localArchive, NeedKey, recoveryKey, type Copy } from "../lib/archives";
import { inTauri, phone } from "../lib/device";
import { reasonOf } from "../lib/format";
import { backup, inspect, revokedMachines } from "../state/backup";
import { emptyMachines, hub } from "../state/hub";
import { forgetTransfer, pendingTransfers, recoverTransfer } from "../state/migration";
import { confirm } from "../state/ui";
import { t } from "../strings";
import { Select } from "./pick";
import { Button, Field, Segmented } from "./ui";

const labels = t.backup;
type Preview = Awaited<ReturnType<typeof inspect>>;

export function Backups(): JSX.Element {
  const [mode, setMode] = createSignal<"save" | "restore">("save");
  const [needed, setNeeded] = createSignal(false);
  const [recovery, setRecovery] = createSignal("");
  const [secret, setSecret] = createSignal("");
  const [list, setList] = createSignal<Copy[]>([]);
  const [local, setLocal] = createSignal("");
  const [selected, setSelected] = createSignal<File>();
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
    setLocal(items[0]?.name ?? "");
  };
  onSettled(() => { void refresh().catch((e) => setError(reasonOf(e))); });
  const reveal = async () => {
    if (secret()) return setSecret("");
    const name = local();
    const opened = selected();
    if (!await confirm(labels.keyWarning, labels.revealKey)) return;
    try {
      const key = await recoveryKey(opened ?? await localArchive(name));
      if (local() === name && mode() === "restore" && selected() === opened) setSecret(key);
    } catch {
      setError(labels.unavailable);
    }
  };
  const download = async () => {
    try {
      const name = local();
      if (inTauri && !phone) {
        const { invoke } = await import("@tauri-apps/api/core");
        await invoke("archive_reveal", { name });
        return;
      }
      const source = await localArchive(name);
      const parts: ArrayBuffer[] = [];
      if (!(source instanceof Blob)) {
        for (let offset = 0; offset < source.size; offset += 1 << 20) {
          parts.push(await source.read(offset, Math.min(source.size, offset + (1 << 20))));
        }
      }
      const blob = new File(source instanceof Blob ? [source] : parts, name, { type: "application/octet-stream" });
      if (phone && navigator.canShare?.({ files: [blob] })) {
        await navigator.share({ files: [blob] });
        return;
      }
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = name;
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(a.href), 30000);
    } catch (error) {
      setError(reasonOf(error));
    }
  };
  const choices = () => emptyMachines().map(({ id, name }) => ({ value: id, label: name }));
  const unavailable = () => busy() || (preview() ? !entry() || !choices().some((c) => c.value === to()) :
    (needed() && !recovery()) || (mode() === "restore" && !selected() && !local()));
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
        const file = selected() ?? await localArchive(local());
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
      setError(reasonOf(error));
    } finally {
      setProgress(undefined);
      setBusy(false);
    }
  };
  return <form class="form backups" onSubmit={run}>
    <h3>{labels.title}</h3>
    <p class="muted">{labels.hint}</p>
    <Show when={mode() === "save" && revokedMachines().length}>
      <p class="muted">{labels.excluded(revokedMachines().map((m) => m.name).join(" · "))}</p>
    </Show>
    <Segmented value={mode()} disabled={busy()} onChange={(value) => { reset(); setSelected(undefined); setMode(value); }}
      options={[{ value: "save", label: labels.make }, { value: "restore", label: labels.restore }]} />
    <Show when={mode() === "restore"}>
      <Show when={list().length}>
        <Field label={labels.local}>
          <Select value={local()} disabled={busy()} onChange={(value) => { reset(); setSelected(undefined); setLocal(value); }}
            options={list().map((item) => ({ value: item.name, label: item.name }))} />
        </Field>
        <div class="form-foot">
          <Button disabled={busy()} onClick={download}>{inTauri && !phone ? labels.reveal : labels.export}</Button>
        </div>
      </Show>
      <Field label={labels.import}>
        <input type="file" accept=".weft" disabled={busy()} onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          if (file) { reset(); setSelected(file); }
          event.currentTarget.value = "";
        }} />
      </Field>
      <Show when={selected()}>{(file) => <code>{file().name}</code>}</Show>
      <Show when={!needed() && (selected() || local())}>
        <Button disabled={busy()} onClick={reveal}>{secret() ? labels.hideKey : labels.revealKey}</Button>
      </Show>
      <Show when={secret()}>{(key) => <Field label={labels.key} hint={labels.keyWarning}>
        <input class="mono" readonly spellcheck={false} value={key()} onFocus={(event) => event.currentTarget.select()} />
      </Field>}</Show>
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
          ({ value: space.machine_id, label: name, note: labels.summary(space.projects.length, space.bots.length, space.sessions.length) }))} />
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
    <footer class="form-foot">
      <Show when={preview()}><Button onClick={reset} disabled={busy()}>{t.common.cancel}</Button></Show>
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
  const settle = async (entry: Entry, discard: boolean) => {
    if (busy()) return;
    setBusy(true);
    setError("");
    try {
      if (discard) {
        if (!await confirm(t.project.forgetWarning, t.project.forget)) return;
        forgetTransfer(entry);
      } else await recoverTransfer(entry);
      setRows((list) => list.filter((row) => row !== entry));
    } catch (error) {
      setError(reasonOf(error));
    } finally {
      setBusy(false);
    }
  };
  return <>
    <Show when={rows().length}><strong>{t.project.pending}</strong></Show>
    <For each={rows()}>{(entry) => (
      <div class="form">
        <span>{hub.machines.find((m) => m.id === entry.space.machine_id)?.name} · {entry.space.projects[0].name}</span>
        <code>{entry.space.projects[0].cwd}</code>
        <div class="form-foot">
          <Button disabled={busy()} onClick={() => void settle(entry, true)}>{t.project.forget}</Button>
          <Button disabled={busy()} onClick={() => void settle(entry, false)}>{t.project.register}</Button>
        </div>
      </div>
    )}</For>
    <Show when={error()}><p class="problem" role="alert">{error()}</p></Show>
  </>;
}
