import { createMemo, createSignal, For, onCleanup, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { branchLabel, compactBytes, reasonOf } from "../lib/format";
import { byId } from "../lib/list";
import { baseName } from "../lib/paths";
import type { Preset, Project } from "../proto";
import { executing, hub, projectAt, sessionOf, targetOfMachine } from "../state/hub";
import { projectTransfer, TransferAbsent } from "../state/projectTransfer";
import { DaemonError, draftsSynced } from "../state/sessions";
import { select, setDialog } from "../state/ui";
import { t } from "../strings";
import { Select } from "./pick";
import { BusyDots, Button, Field, Icon } from "./ui";

type Job = ReturnType<typeof projectTransfer>;
type Snapshot = NonNullable<Awaited<ReturnType<Job["prepare"]>>>;
type Phase = "choose" | "preparing" | "start" | "copying" | "checking" | "registering" | "done";

function transferProblem(error: unknown): string {
  const reason = reasonOf(error);
  const messages = t.project;
  if (reason.startsWith("destination project changed")) return messages.targetChanged;
  if (reason === "source session changed" || reason === "source session disappeared") return messages.sourceChanged;
  if (reason === "choose a CLI home outside the existing project") return messages.separateHome;
  if (reason.startsWith("destination already exists")) return messages.duplicate;
  if (reason === "restore in progress") return messages.verifying;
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
  copyId?: string; existing?: Project | null;
}): JSX.Element {
  const [folder, setFolder] = createSignal(untrack(() => props.project.cwd));
  const [phase, setPhase] = createSignal<Phase>("choose");
  const [ready, setReady] = createSignal<Snapshot>();
  const [problem, setProblem] = createSignal("");
  const [progress, setProgress] = createSignal(0);
  const [copied, setCopied] = createSignal(false);
  const [route, setRoute] = createSignal<{ from: string; to: string; existing: boolean; title?: string }>();
  const sources = createMemo(() => {
    const paths = new Map([[props.project.cwd, t.project.projectRoot]]);
    for (const session of hub.sessions) {
      if (session.project_id !== props.project.id || paths.has(session.cwd)) continue;
      paths.set(session.cwd, session.worktree ? branchLabel(session.worktree) : baseName(session.cwd) || session.cwd);
    }
    return [...paths].map(([value, label]) => ({ value, label, note: value }));
  });
  const machine = () => byId(hub.machines, props.machineId);
  const origin = () => byId(hub.machines, props.project.machine_id);
  const isolated = () => origin()?.endpoint?.isolated || machine()?.endpoint?.isolated;
  const online = () => !isolated() && origin()?.endpoint && machine()?.endpoint &&
    origin()?.online && machine()?.online && hub.status === "online";
  // Only an explicit new directory uses the typed path. A missing selection has no fallback.
  const path = () => props.existing === undefined ? props.cwd.trim().replace(/[\\/]+$/, "") : props.existing?.cwd ?? "";
  const [withHistory, setWithHistory] = createSignal(true);
  const [selected, setSelected] = createSignal<Record<string, string>>({});
  const sessions = createMemo(() => {
    if (!props.copyId) return hub.sessions.filter((s) => s.project_id === props.project.id);
    const source = sessionOf(props.copyId);
    return source && !source.archived && source.project_id === props.project.id ? [source] : [];
  });
  const unavailable = () => {
    if (!props.copyId) return "";
    if (!sessions().length) return t.project.sourceChanged;
    if (executing(sessions()[0])) return t.project.activeThread;
    if (!props.machineId || props.existing === null) return "";
    if (props.existing === undefined && path() &&
        (!/^(?:~[\\/]|[A-Za-z]:[\\/]|\/|\\\\)/.test(path()) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(path()))) {
      return t.project.invalidPath;
    }
    const [owner] = owners();
    if (!owner || !mapped(owner)) return owner && choices(owner).length ? t.project.targetChanged : t.project.newPreset;
    return "";
  };
  const owners = createMemo(() => {
    const ids = new Set(sessions().map((s) => s.preset_id));
    return hub.presets.filter((preset) => ids.has(preset.id));
  });
  const choices = (preset: Preset) => hub.presets.filter((b) => b.machine_id === props.machineId && b.cli === preset.cli);
  const choiceKey = (preset: Preset) => props.copyId ? props.machineId + preset.id : preset.id;
  const mapped = (preset: Preset) => {
    const options = choices(preset);
    const id = selected()[choiceKey(preset)];
    const chosen = options.find((b) => b.id === id);
    if (props.copyId && id) return chosen;
    return chosen ?? options.find((b) => b.model === preset.model) ?? options[0];
  };
  const include = () => withHistory() && sessions().length > 0;
  // A history transfer reconstructs all related checkouts from the project root.
  const source = () => props.copyId || include() || !sources().some((s) => s.value === folder()) ? props.project.cwd : folder();
  let job: Job | undefined;
  let closed = false;
  let busy = false;
  const reset = () => {
    job?.close();
    job = undefined;
    if (closed) return;
    setReady(undefined);
    setRoute(undefined);
    setCopied(false);
    setProblem("");
    setProgress(0);
    setPhase("choose");
  };
  onCleanup(() => { closed = true; reset(); });

  const prepare = async () => {
    const from = targetOfMachine(props.project.machine_id);
    const to = targetOfMachine(props.machineId);
    if (!from || !to || !online() || !path() || from.machineId === to.machineId || unavailable()) return;
    const project = { id: props.existing?.id ?? null, make_general: false, machine_id: to.machineId, cwd: path(),
      name: props.existing?.name ?? (props.name.trim() || props.project.name) };
    if (!project.id && projectAt(project.machine_id, project.cwd)) throw new Error(t.project.duplicate);
    if (include() && !draftsSynced()) throw new Error(t.settings.waitDraft);
    const root = source();
    setRoute({ from: project.id ? sessions()[0].cwd : root, to: project.cwd, existing: !!project.id,
      title: props.copyId ? sessions()[0]?.title || t.side.untitled : undefined });
    setPhase("preparing");
    const presets = new Map(owners().map((preset) => [preset.id, mapped(preset)?.id ?? ""]));
    const prepared = projectTransfer(from, to, project, include() ? sessions() : [], presets, props.copyId);
    job = prepared;
    const snapshot = await prepared.prepare(root);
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
        const registered = await active.register();
        if (props.copyId) setRoute((r) => r && { ...r, to: registered.sessions[0].cwd });
        setPhase("done");
      }
    } catch (error) {
      const absent = error instanceof TransferAbsent;
      const lost = phase() === "checking" && !absent && !(error instanceof DaemonError);
      if (lost) setCopied(true);
      if (!ready() || absent || error instanceof DaemonError && !copied()) reset();
      setProblem(transferProblem(error));
      setPhase(job ? "start" : "choose");
    } finally {
      busy = false;
    }
  };
  const status = () => {
    const current = phase();
    if (current === "done" && props.copyId) return t.project.copyDone;
    return current === "choose" || current === "start" ? "" : t.project[current];
  };
  const destination = () => hub.projects.find((p) => p.machine_id === props.machineId && p.cwd === route()?.to);
  const choosing = () => phase() === "choose";
  const idle = () => choosing() || phase() === "start";
  const blocked = () => choosing() ? unavailable() : props.copyId && !copied() ? job?.changed() : "";
  const openCopy = () => {
    if (!job?.targetId) return;
    select(job.targetId);
    props.onClose();
  };
  return (
    <form class="form" onSubmit={submit} style={{ "overflow-wrap": props.copyId ? "anywhere" : undefined }}>
      <Show when={choosing()}>
        <Show when={props.copyId && sessions().length}>
          <strong>{sessions()[0]?.title || t.side.untitled}</strong>
        </Show>
        {props.children}
        <Show when={sessions().length > 0}>
          <Show when={!props.copyId}>
            <label><input type="checkbox" checked={withHistory()} onChange={(e) => setWithHistory(e.currentTarget.checked)} />
              {t.project.include(sessions().length)}</label>
          </Show>
          <Show when={include()}>
            <p class="form-note">{props.copyId ? t.project.threadScope : t.project.includeHint}</p>
            <For each={owners()}>{(preset) =>
              <Field label={t.cli[preset.cli] + " · " + preset.name + " → " + t.session.preset}>
                <Select value={mapped(preset)?.id ?? ""}
                  placeholder={props.copyId ? t.session.preset : t.project.missingPreset}
                  options={choices(preset).map((b) => ({ label: b.name, value: b.id, note: b.model ?? t.chat.cliModel }))}
                  onChange={(value) => setSelected((previous) => ({ ...previous, [choiceKey(preset)]: value }))} />
              </Field>
            }</For>
          </Show>
        </Show>
        <Show when={!props.copyId && !include() && sources().length > 1}>
          <Field label={t.project.source}>
            <Select value={source()} options={sources()} onChange={setFolder} />
          </Field>
        </Show>
        <Show when={props.existing === undefined}><p class="form-note">{t.project.scope}</p></Show>
      </Show>
      <Show when={!choosing()}>
        <section class="transfer-card">
          <Show when={route()?.title}>{(title) => <strong>{title()}</strong>}</Show>
          <div class="transfer-route">
            <div><span>{t.project.from}</span><strong>{origin()?.name}</strong><code>{route()?.from}</code></div>
            <div><span>{t.project.to}</span><strong>{machine()?.name}</strong><code>{route()?.to}</code></div>
          </div>
          <Show when={ready()}>{(item) => <>
            <dl class="transfer-stats">
              <div><dt>{t.project.files}</dt><dd>{item().files.toLocaleString()}</dd></div>
              <div><dt>{t.project.size}</dt><dd>{compactBytes(item().bytes)}</dd></div>
              <div><dt>{t.project.skipped}</dt><dd>{item().skipped.toLocaleString()}</dd></div>
            </dl>
            <Show when={item().sessions}>
              <p>{props.copyId ? route()?.existing ? t.project.atRoot : t.project.plusFolder :
                t.project.include(item().sessions)}</p>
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
        <Show when={phase() === "start" && !copied() && !route()?.existing}>
          <div class="transfer-scope">
            <p>{ready()?.git ? t.project.history : t.project.filesOnly}</p>
            <p class="form-note">{t.project.excluded}</p>
            <Show when={ready()?.git && ready()?.skipped}><p class="form-note">{t.project.tracked}</p></Show>
          </div>
        </Show>
      </Show>
      <Show when={idle() && !copied() && !online()}><p class="problem">
        {isolated() ? t.project.isolated : origin()?.online ? t.project.otherMachine : t.link.machineOffline}
      </p></Show>
      <Show when={idle() && (blocked() || problem())}>{(message) =>
        <p role="alert" class="problem">{copied() ? t.project.checkReceipt : ""} {message()}</p>
      }</Show>
      <Show when={phase() === "done"}><p class="form-note">{props.copyId ? t.project.copyKept : t.project.kept}</p></Show>
      <footer class="form-foot">
        <Show when={phase() === "start" && !copied()}><Button onClick={reset}>{t.project.reset}</Button></Show>
        <span class="grow" />
        <Button onClick={props.onClose}>{copied() || phase() === "checking" ? t.common.close : t.common.cancel}</Button>
        <Show when={phase() === "done" && props.copyId && sessionOf(job?.targetId)}>
          <Button kind="primary" onClick={openCopy}>{t.project.openCopy}</Button>
        </Show>
        <Show when={phase() === "done" && !props.copyId && destination()}>{(project) => (
          <Button kind="primary" onClick={() => setDialog({ kind: "session", project: project() })}>
            {t.side.newSession}
          </Button>
        )}</Show>
        <Show when={idle()}>
          <Button type="submit" kind="primary"
            disabled={copied() ? hub.status !== "online" : !online() || !path() || !!blocked()}>
            {choosing() ? props.copyId ? t.project.previewCopy : t.project.prepare :
              copied() ? t.project.register : progress() ? t.project.resume : props.copyId ? t.project.startCopy : t.project.start}
          </Button>
        </Show>
      </footer>
    </form>
  );
}
