import { createMemo, createSignal, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { reasonOf } from "../lib/format";
import type { Cli, Reply } from "../proto";
import { hub, targetOfMachine } from "../state/hub";
import { ask, invalidateExtensions } from "../state/sessions";
import { confirm } from "../state/ui";
import { t } from "../strings";
import { Select } from "./pick";
import { Button, Field, Segmented } from "./ui";

export function HarnessSettings(): JSX.Element {
  const labels = t.harnessConfig;
  const [machine, setMachine] = createSignal(untrack(() => hub.machines.find((one) => one.online)?.id ?? ""));
  const current = createMemo(() => hub.machines.find((one) => one.id === machine()));
  const [cli, setCli] = createSignal<Cli>(untrack(() => current()?.clis[0] ?? "codex"));
  const [file, setFile] = createSignal<Extract<Reply, { kind: "harness_config" }>>();
  const [text, setText] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [problem, setProblem] = createSignal("");
  const [saved, setSaved] = createSignal(false);
  const clear = () => {
    setFile(undefined);
    setText("");
    setProblem("");
    setSaved(false);
  };
  const access = async (save: boolean) => {
    const target = targetOfMachine(machine());
    if (!target || !current()?.online || busy()) return;
    if (save && !(await confirm(labels.confirm, t.settings.save))) return;
    setBusy(true);
    setSaved(false);
    setProblem("");
    try {
      const reply = await ask(target, { kind: "harness_config", cli: cli(),
        revision: save ? file()!.revision : null, text: save ? text() : null }, "harness_config");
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
  return (
    <section class="form section harness-config">
      <h3>{labels.title}</h3>
      <Select value={machine()} label={labels.machine} disabled={busy() || !!file()}
        options={hub.machines.map((one) => ({ value: one.id, label: one.name, note: one.online ? "" : t.side.offline }))}
        onChange={(id) => {
          setMachine(id);
          setCli(hub.machines.find((one) => one.id === id)?.clis[0] ?? "codex");
          clear();
        }} />
      <Segmented value={cli()} disabled={busy() || !!file()}
        options={(current()?.clis ?? []).map((value) => ({ value, label: t.cli[value] }))}
        onChange={(value) => { setCli(value); clear(); }} />
      <p class="muted">{labels.hint}</p>
      <Show when={cli() === "agy"}><p class="muted">{labels.agyMemory}</p></Show>
      <Show when={file()} fallback={
        <Button onClick={() => access(false)} disabled={busy() || !current()?.online || !current()?.clis.includes(cli())}>
          {busy() ? t.chat.loading : labels.open}
        </Button>
      }>{(loaded) => (
        <>
          <Field label={loaded().path} hint={loaded().revision === "missing" ? labels.absent : undefined}>
            <textarea class="mono" rows={12} spellcheck={false} autocapitalize="off" autocomplete="off"
              autocorrect="off" wrap="off" value={text()} disabled={busy()}
              onInput={(event) => { setText(event.currentTarget.value); setSaved(false); }} />
          </Field>
          <footer class="form-foot">
            <Button disabled={busy()} onClick={clear}>{labels.close}</Button>
            <span class="grow" />
            <Button kind="primary" disabled={busy() || text() === loaded().text || !current()?.online}
              onClick={() => access(true)}>{t.settings.save}</Button>
          </footer>
        </>
      )}</Show>
      <Show when={saved()}><p role="status">{labels.saved}</p></Show>
      <Show when={problem()}><p class="problem" role="alert">{problem()}</p></Show>
    </section>
  );
}
