import { createSignal, onSettled, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { reasonOf } from "../lib/format";
import type { Cli } from "../proto";
import { hub, targetOfMachine } from "../state/hub";
import { ask, invalidateExtensions } from "../state/sessions";
import { configBuffer, configDrafts as edits, keepConfig, confirm } from "../state/ui";
import { t } from "../strings";
import { Button, CopyMessage, IconButton } from "./ui";

/** Read only on demand. The revision belongs to the displayed file. */
export function HarnessSettings(props: { machine: string; cli: Cli }): JSX.Element {
  const labels = t.harnessConfig;
  const id = untrack(() => props.machine + "/" + props.cli);
  const draft = edits.get(id);
  // A save may outlive the dialog. A reopened editor keeps typing against
  // the same revision, including the acknowledgement still on its way.
  const buffer = draft?.buffer ?? configBuffer();
  const [file, setFile] = buffer.file;
  const [saving, setSaving] = buffer.saving;
  const [text, setText] = createSignal(draft?.text ?? "");
  const machine = () => hub.machines.find((machine) => machine.id === props.machine);
  const offline = () => !machine()?.online || !machine()?.clis.includes(props.cli);
  const [loading, setLoading] = createSignal(false);
  const busy = () => loading() || saving();
  const [problem, setProblem] = buffer.problem;
  const [saved, setSaved] = createSignal(false);
  const access = async (save: boolean) => {
    const target = targetOfMachine(props.machine);
    if (busy() || !target || offline()) return;
    const previous = file();
    if (save && (!previous || !await confirm(labels.confirm, t.settings.save))) return;
    if (!save && previous && text() !== previous.text && !await confirm(labels.discard, t.viewer.reload)) return;
    const edit = edits.get(id);
    if (save) setSaving(true);
    else setLoading(true);
    setSaved(false);
    setProblem("");
    try {
      const reply = await ask(target, { kind: "harness_config", cli: props.cli,
        revision: save ? previous!.revision : null, text: save ? text() : null }, "harness_config");
      const latest = edits.get(id);
      if (latest === edit || latest?.buffer === buffer && latest.text === reply.text) keepConfig(id);
      setFile(reply);
      if (!latest || latest === edit || latest.text === reply.text) setText(reply.text);
      setSaved(save && latest === edit);
      if (save) invalidateExtensions(target.machineId);
    } catch (error) {
      const latest = edits.get(id);
      if (save && latest?.buffer === buffer && latest.text === previous?.text) keepConfig(id);
      const reason = reasonOf(error);
      setProblem(reason.includes("TOML") ? labels.invalidToml : reason.includes("JSON object") ? labels.invalidJson :
        reason.includes("settings changed") ? labels.conflict : reason);
    } finally {
      if (save) setSaving(false);
      else setLoading(false);
    }
  };
  onSettled(() => { if (!draft) void access(false); });
  return <section class="harness-config">
    <div class="form-foot">
      <strong>{t.cli[props.cli]} · {labels.title}</strong>
      <span class="grow" />
      <Show when={file() && text()}><CopyMessage text={text} /></Show>
      <Show when={file() && text() !== file()?.text}>
        <Button disabled={busy()} onClick={async () => {
          if (!await confirm(labels.discard, labels.reset)) return;
          keepConfig(id);
          setText(file()!.text);
          setProblem("");
        }}>{labels.reset}</Button>
      </Show>
      <IconButton label={t.viewer.reload} icon="refresh" disabled={busy() || offline()} onClick={() => access(false)} />
      <Button kind="primary" disabled={busy() || offline() || !file() || file()?.text === text()} onClick={() => access(true)}>
        {t.settings.save}
      </Button>
    </div>
    <p class="muted">{offline() ? labels.offline : labels.hint}</p>
    <Show when={props.cli === "agy"}><p class="muted">{labels.agyMemory}</p></Show>
    <Show when={busy()}><p role="status">{t.chat.loading}</p></Show>
    <Show when={problem()}><p role="alert" class="problem">{problem()}</p></Show>
    <Show when={file()}>{(loaded) => <>
      <code>{loaded().path}</code>
      <Show when={loaded().revision === "missing"}><p class="muted">{labels.absent}</p></Show>
      <textarea class="mono" aria-label={labels.title} spellcheck={false} autocomplete="off" autocapitalize="off"
        autocorrect="off" wrap="off" rows={12} value={text()} disabled={loading()}
        onInput={(event) => {
          const value = event.currentTarget.value;
          if (value === loaded().text && !saving()) {
            keepConfig(id);
            setProblem("");
          }
          else keepConfig(id, { text: value, buffer, machine: props.machine,
            name: machine()?.name ?? draft?.name ?? "", cli: props.cli });
          setText(value);
          setSaved(false);
        }} />
    </>}</Show>
    <Show when={saved()}><p role="status">{labels.saved}</p></Show>
  </section>;
}
