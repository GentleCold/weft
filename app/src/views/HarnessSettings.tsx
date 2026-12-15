import { createSignal, onSettled, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { reasonOf } from "../lib/format";
import { newer } from "../lib/update";
import type { Cli, Reply } from "../proto";
import { hub, targetOfMachine } from "../state/hub";
import { ask, invalidateExtensions } from "../state/sessions";
import { confirm } from "../state/ui";
import { t } from "../strings";
import { Button, IconButton } from "./ui";

type Config = Extract<Reply, { kind: "harness_config" }>;
// Settings can contain secrets. Keep unsaved edits in memory only, including
// their original revision, across disconnects and changes of machine.
const edits = new Map<string, { file: Config; text: string }>();

/** Read only on demand. The revision belongs to the displayed file. */
export function HarnessSettings(props: { machine: string; cli: Cli }): JSX.Element {
  const labels = t.harnessConfig;
  const id = untrack(() => props.machine + "/" + props.cli);
  const draft = edits.get(id);
  const [file, setFile] = createSignal<Config | undefined>(draft?.file);
  const [text, setText] = createSignal(draft?.text ?? "");
  const offline = () => !hub.machines.find((machine) => machine.id === props.machine)?.online;
  const [busy, setBusy] = createSignal(false);
  const [problem, setProblem] = createSignal("");
  const [saved, setSaved] = createSignal(false);
  const access = async (save: boolean) => {
    const target = targetOfMachine(props.machine);
    const version = hub.machines.find((m) => m.id === props.machine)?.version;
    if (busy() || !target || offline()) return;
    if (version && newer("0.1.7", version)) return setProblem(labels.upgrade);
    const previous = file();
    if (save && (!previous || !await confirm(labels.confirm, t.settings.save))) return;
    if (!save && previous && text() !== previous.text && !await confirm(labels.discard, t.viewer.reload)) return;
    const edit = edits.get(id);
    setBusy(true);
    setSaved(false);
    setProblem("");
    try {
      const reply = await ask(target, { kind: "harness_config", cli: props.cli,
        revision: save ? previous!.revision : null, text: save ? text() : null }, "harness_config");
      if (edits.get(id) === edit) edits.delete(id);
      setFile(reply);
      setText(reply.text);
      setSaved(save);
      if (save) invalidateExtensions(target.machineId);
    } catch (error) {
      const reason = reasonOf(error);
      setProblem(reason.includes("TOML") ? labels.invalidToml : reason.includes("JSON object") ? labels.invalidJson :
        reason.includes("settings changed") ? labels.conflict : reason);
    } finally {
      setBusy(false);
    }
  };
  onSettled(() => { if (!draft) void access(false); });
  return <section class="harness-config">
    <div class="form-foot">
      <strong>{t.cli[props.cli]} · {labels.title}</strong>
      <span class="grow" />
      <IconButton label={t.viewer.reload} icon="refresh" disabled={busy() || offline()} onClick={() => access(false)} />
      <Button kind="primary" disabled={busy() || offline() || !file() || file()?.text === text()} onClick={() => access(true)}>
        {t.settings.save}
      </Button>
    </div>
    <p class="muted">{labels.hint}</p>
    <Show when={props.cli === "agy"}><p class="muted">{labels.agyMemory}</p></Show>
    <Show when={busy()}><p role="status">{t.chat.loading}</p></Show>
    <Show when={problem()}><p role="alert" class="problem">{problem()}</p></Show>
    <Show when={file()}>{(loaded) => <>
      <code>{loaded().path}</code>
      <Show when={loaded().revision === "missing"}><p class="muted">{labels.absent}</p></Show>
      <textarea class="mono" aria-label={labels.title} spellcheck={false} autocomplete="off" autocapitalize="off"
        autocorrect="off" wrap="off" rows={12} value={text()} disabled={busy()}
        onInput={(event) => {
          const value = event.currentTarget.value;
          if (value === loaded().text) edits.delete(id);
          else edits.set(id, { text: value, file: loaded() });
          setText(value);
          setSaved(false);
        }} />
    </>}</Show>
    <Show when={saved()}><p role="status">{labels.saved}</p></Show>
  </section>;
}
