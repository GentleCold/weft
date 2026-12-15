import { createMemo, createSignal, For, onCleanup, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { branchLabel, compactBytes, reasonOf } from "../lib/format";
import { byId } from "../lib/list";
import type { Bot, Project } from "../proto";
import { hub, projectAt, targetOfMachine } from "../state/hub";
import { migration } from "../state/migration";
import { draftsSynced } from "../state/sessions";
import { setDialog } from "../state/ui";
import { t } from "../strings";
import { Select } from "./pick";
import { BusyDots, Button, Field, Icon } from "./ui";

type Job = ReturnType<typeof migration>;
type Snapshot = NonNullable<Awaited<ReturnType<Job["prepare"]>>>;
type Phase = "choose" | "preparing" | "start" | "copying" | "checking" | "registering" | "done";

function transferProblem(error: unknown): string {
  const reason = reasonOf(error);
  const messages = t.project;
  if (reason.startsWith("destination already exists")) return messages.duplicate;
  if (reason.startsWith("transfer expired")) return messages.expired;
  if (reason.startsWith("project exceeds")) return messages.tooLarge;
  if (reason.startsWith("file changed during snapshot")) return messages.changed;
  if (reason.startsWith("no transferable files")) return messages.noFiles;
  if (/^(choose a new directory|choose an absolute destination|destination parent)/.test(reason)) return messages.invalidPath;
  if (/^(external Git|Git worktree belongs|Git root does not match|linked Git metadata)/.test(reason)) return messages.unsafeGit;
  return reason;
}

export function TransferForm(props: {
  project: Project; machineId: string; cwd: string; name: string; children: JSX.Element; onClose: () => void;
}): JSX.Element {
  const [source, setSource] = createSignal(untrack(() => props.project.cwd));
  const [phase, setPhase] = createSignal<Phase>("choose");
  const [ready, setReady] = createSignal<Snapshot>();
  const [problem, setProblem] = createSignal("");
  const [progress, setProgress] = createSignal(0);
  const [copied, setCopied] = createSignal(false);
  const sources = createMemo(() => {
    const paths = new Map([[props.project.cwd, t.project.projectRoot]]);
    for (const session of hub.sessions) {
      if (session.project_id === props.project.id && session.worktree) {
        paths.set(session.cwd, branchLabel(session.worktree));
      }
    }
    return [...paths].map(([value, label]) => ({ value, label, note: value }));
  });
  const machine = () => byId(hub.machines, props.machineId);
  const origin = () => byId(hub.machines, props.project.machine_id);
  const online = () => origin()?.online && machine()?.online && hub.status === "online";
  const path = () => props.cwd.trim().replace(/[\\/]+$/, "");
  const [withHistory, setWithHistory] = createSignal(true);
  const [selected, setSelected] = createSignal<Record<string, string>>({});
  const available = () => origin()?.project_history && machine()?.project_history;
  const sessions = createMemo(() => hub.sessions.filter((s) => s.project_id === props.project.id));
  const owners = createMemo(() => {
    const ids = new Set(sessions().map((s) => s.bot_id));
    return hub.bots.filter((bot) => ids.has(bot.id));
  });
  const choices = (bot: Bot) => hub.bots.filter((b) => b.machine_id === props.machineId && b.cli === bot.cli);
  const mapped = (bot: Bot) => {
    const options = choices(bot);
    return options.find((b) => b.id === selected()[bot.id]) ?? options.find((b) => b.model === bot.model) ?? options[0];
  };
  const include = () => !!available() && withHistory() && sessions().length > 0;
  let job: Job | undefined;
  let closed = false;
  let busy = false;
  const reset = () => {
    job?.close();
    job = undefined;
    if (closed) return;
    setReady(undefined);
    setProblem("");
    setProgress(0);
    setPhase("choose");
  };
  onCleanup(() => { closed = true; reset(); });

  const prepare = async () => {
    const from = targetOfMachine(props.project.machine_id);
    const to = targetOfMachine(props.machineId);
    if (!from || !to || !online() || !path() || from.machineId === to.machineId) return;
    const project = { id: null, machine_id: to.machineId, cwd: path(), name: props.name.trim() || props.project.name };
    if (projectAt(project.machine_id, project.cwd)) {
      throw new Error(t.project.duplicate);
    }
    if (include() && !draftsSynced()) throw new Error(t.settings.waitDraft);
    setPhase("preparing");
    const bots = new Map(owners().map((bot) => [bot.id, mapped(bot)?.id ?? ""]));
    const prepared = migration(from, to, project, include() ? sessions() : [], bots);
    job = prepared;
    const snapshot = await prepared.prepare(source());
    if (closed || !snapshot) return;
    setReady(snapshot);
    setPhase("start");
  };
  const submit = async (event: SubmitEvent) => {
    event.preventDefault();
    if (busy || phase() === "done") return;
    busy = true;
    setProblem("");
    try {
      if (!job) await prepare();
      else {
        const active = job;
        if (!copied()) {
          setPhase("copying");
          const installed = await active.copy(setProgress, () => setPhase("checking"));
          if (!installed) return;
          setCopied(true);
        }
        setPhase("registering");
        await active.register();
        setPhase("done");
      }
    } catch (error) {
      if (!ready()) reset();
      setProblem((phase() === "checking" ? (ready()?.sessions ? t.project.checkReceipt : t.project.uncertain) + " " : "") + transferProblem(error));
      setPhase(job ? "start" : "choose");
    } finally {
      busy = false;
    }
  };
  const status = () => {
    const current = phase();
    return current === "choose" || current === "start" ? "" : t.project[current];
  };
  const destination = () => hub.projects.find((entry) => entry.machine_id === props.machineId && entry.cwd === path());
  const choosing = () => phase() === "choose";
  const idle = () => choosing() || phase() === "start";
  return (
    <form class="form" onSubmit={submit}>
      <Show when={choosing()}>
        <Field label={t.project.source}>
          <Select value={source()} options={sources()} onChange={setSource} />
        </Field>
        {props.children}
        <p class="form-note">{t.project.scope}</p>
        <Show when={sessions().length > 0}>
          <Show when={available()} fallback={<p class="form-note">{t.project.updateMachines}</p>}>
            <label><input type="checkbox" checked={withHistory()} onChange={(e) => setWithHistory(e.currentTarget.checked)} />
              {t.project.include(sessions().length)}</label>
            <Show when={include()}>
              <p class="form-note">{t.project.includeHint}</p>
              <For each={owners()}>{(bot) =>
                <Field label={t.cli[bot.cli] + " · " + bot.name + " → " + t.session.bot}>
                  <Select value={mapped(bot)?.id ?? ""} placeholder={t.project.missingBot}
                    options={choices(bot).map((b) => ({ label: b.name, value: b.id, note: b.model ?? t.chat.cliModel }))}
                    onChange={(value) => setSelected((previous) => ({ ...previous, [bot.id]: value }))} />
                </Field>
              }</For>
            </Show>
          </Show>
        </Show>
        <Show when={!online()}><p class="problem">{origin()?.online ? t.project.otherMachine : t.link.machineOffline}</p></Show>
      </Show>
      <Show when={!choosing()}>
        <section class="transfer-card">
          <div class="transfer-route">
            <div><span>{t.project.from}</span><strong>{origin()?.name}</strong><code>{source()}</code></div>
            <div><span>{t.project.to}</span><strong>{machine()?.name}</strong><code>{path()}</code></div>
          </div>
          <Show when={ready()}>{(item) => <>
            <dl class="transfer-stats">
              <div><dt>{t.project.files}</dt><dd>{item().files.toLocaleString()}</dd></div>
              <div><dt>{t.project.size}</dt><dd>{compactBytes(item().bytes)}</dd></div>
              <div><dt>{t.project.skipped}</dt><dd>{item().skipped.toLocaleString()}</dd></div>
            </dl>
            <Show when={item().sessions}>
              <p>{t.project.include(item().sessions)}</p>
              <Show when={item().missing}><p class="problem">{t.project.missing(item().missing)}</p></Show>
            </Show>
            <Show when={phase() === "copying" || (progress() > 0 && phase() === "start" && !copied())}>
              <div class="transfer-progress">
                <progress value={progress()} max={item().bytes} aria-label={t.project.copying} />
                <code>{Math.floor(100 * progress() / item().bytes)}%</code>
              </div>
            </Show>
          </>}</Show>
          <div role="status" class={{ "transfer-status": true, complete: phase() === "done" }}>
            <Show when={status()}>
              <Show when={phase() === "done"} fallback={<BusyDots />}><Icon name="check" /></Show>
              <strong>{status()}</strong>
            </Show>
          </div>
        </section>
        <Show when={phase() === "start" && !copied()}>
          <div class="transfer-scope">
            <p>{ready()?.git ? t.project.history : t.project.filesOnly}</p>
            <p class="form-note">{t.project.excluded}</p>
            <Show when={ready()?.git && ready()?.skipped}><p class="form-note">{t.project.tracked}</p></Show>
          </div>
        </Show>
      </Show>
      <Show when={problem()}><p role="alert" class="problem">{copied() ? (ready()?.sessions ? t.project.checkReceipt : t.project.notRegistered) : ""} {problem()}</p></Show>
      <Show when={phase() === "done"}><p class="form-note">{t.project.kept}</p></Show>
      <footer class="form-foot">
        <Show when={phase() === "start" && !copied()}><Button onClick={reset}>{t.project.reset}</Button></Show>
        <span class="grow" />
        <Button onClick={props.onClose}>{copied() || phase() === "checking" ? t.common.close : t.common.cancel}</Button>
        <Show when={phase() === "done" && destination()}>{(project) => (
          <Button kind="primary" onClick={() => setDialog({ kind: "session", project: project() })}>
            {t.side.newSession}
          </Button>
        )}</Show>
        <Show when={idle()}>
          <Button type="submit" kind="primary" disabled={copied() ? hub.status !== "online" : !online() || !path()}>
            {choosing() ? t.project.prepare : copied() ? t.project.register : progress() ? t.project.resume : t.project.start}
          </Button>
        </Show>
      </footer>
    </form>
  );
}
