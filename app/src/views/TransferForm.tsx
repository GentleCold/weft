import { createMemo, createSignal, onCleanup, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { branchLabel, compactBytes, reasonOf } from "../lib/format";
import { byId } from "../lib/list";
import type { Project, ProjectInput, Reply, Transfer } from "../proto";
import { hub, registerCopy, targetOfMachine } from "../state/hub";
import { ask, type Target } from "../state/sessions";
import { t } from "../strings";
import { Select } from "./pick";
import { Button, Field } from "./ui";

type Snapshot = Extract<Reply, { kind: "project_snapshot" }>;
type Phase = "choose" | "preparing" | "start" | "copying" | "checking" | "registering" | "done";

function transfer<K extends Reply["kind"]>(target: Target, action: Transfer, kind: K) {
  return ask(target, { kind: "project_transfer", action }, kind);
}

function cancel(target: Target, id: string): void {
  void transfer(target, { step: "cancel", id }, "transferred").catch(() => {});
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
  let job: { from: Target; to: Target; project: ProjectInput; snapshot: Snapshot; receiver?: string; offset: number } | undefined;
  let closed = false;
  let busy = false;
  const reset = () => {
    if (job) {
      cancel(job.from, job.snapshot.id);
      if (job.receiver) cancel(job.to, job.receiver);
    }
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
    if (hub.projects.some((entry) => entry.machine_id === project.machine_id && entry.cwd === project.cwd)) {
      throw new Error(t.project.duplicate);
    }
    setPhase("preparing");
    const snapshot = await transfer(from, { step: "prepare", path: source() }, "project_snapshot");
    if (closed) return cancel(from, snapshot.id);
    job = { from, to, project, snapshot, offset: 0 };
    setReady(snapshot);
    setPhase("start");
  };
  const copy = async (current: NonNullable<typeof job>) => {
    const { from, to, project, snapshot: { id, bytes, digest } } = current;
    setPhase("copying");
    if (!current.receiver) {
      const incoming = await transfer(to, { step: "receive", path: project.cwd, bytes, digest }, "receiving");
      if (closed) return cancel(to, incoming.id);
      current.receiver = incoming.id;
    }
    const read = (offset: number) => offset < bytes ? transfer(from, { step: "read", id, offset }, "project_chunk") : null;
    let chunk = await read(current.offset);
    while (chunk && !closed) {
      const { data } = chunk;
      const offset = current.offset;
      const next = offset + (data.length / 4) * 3 - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
      const [, following] = await Promise.all([
        transfer(to, { step: "write", id: current.receiver, offset, data }, "transferred"), read(next),
      ]);
      current.offset = next;
      setProgress(next);
      chunk = following;
    }
    if (closed) return;
    setPhase("checking");
    try {
      await transfer(to, { step: "finish", id: current.receiver }, "transferred");
    } catch (error) {
      current.receiver = undefined;
      current.offset = 0;
      setProgress(0);
      throw new Error(`${t.project.uncertain} ${reasonOf(error)}`);
    }
    current.receiver = undefined;
    setCopied(true);
    cancel(from, id);
    await register(project);
  };
  const register = async (project: ProjectInput) => {
    setPhase("registering");
    await registerCopy(project);
    setPhase("done");
  };
  const submit = async (event: SubmitEvent) => {
    event.preventDefault();
    if (busy || phase() === "done") return;
    busy = true;
    setProblem("");
    try {
      if (!job) await prepare();
      else if (!copied()) await copy(job);
      else await register(job.project);
    } catch (error) {
      setProblem(reasonOf(error));
      setPhase(job ? "start" : "choose");
    } finally {
      busy = false;
    }
  };
  const status = () => {
    const current = phase();
    return current === "choose" || current === "start" ? "" : t.project[current];
  };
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
        <Show when={!online()}><p class="problem">{origin()?.online ? t.project.otherMachine : t.link.machineOffline}</p></Show>
      </Show>
      <Show when={!choosing()}>
        <section class="transfer-card" aria-live="polite">
          <strong>{origin()?.name} → {machine()?.name}</strong>
          <code>{source()} → {path()}</code>
          <Show when={ready()}>{(item) => <>
            <span>{t.project.snapshot(item().files, compactBytes(item().bytes), item().skipped)}</span>
            <Show when={phase() === "copying" || progress() > 0}>
              <progress value={progress()} max={item().bytes} aria-label={t.project.copying} />
              <span>{compactBytes(progress())} / {compactBytes(item().bytes)}</span>
            </Show>
          </>}</Show>
          <Show when={status()}><strong>{status()}</strong></Show>
        </section>
        <Show when={phase() === "start" && !copied()}>
          <p class="form-note">{t.project.excluded}</p>
          <Show when={ready()?.git}><p class="form-note">{t.project.history}</p></Show>
        </Show>
      </Show>
      <Show when={problem()}><p role="alert" class="problem">{copied() ? t.project.notRegistered : ""} {problem()}</p></Show>
      <Show when={phase() === "done"}><p class="form-note">{t.project.kept}</p></Show>
      <footer class="form-foot">
        <Show when={phase() === "start" && !copied()}><Button onClick={reset}>{t.project.reset}</Button></Show>
        <span class="grow" />
        <Button onClick={props.onClose}>{copied() || phase() === "checking" ? t.common.close : t.common.cancel}</Button>
        <Show when={idle()}>
          <Button type="submit" kind="primary" disabled={copied() ? hub.status !== "online" : !online() || !path()}>
            {choosing() ? t.project.prepare : copied() ? t.project.register : progress() ? t.project.resume : t.project.start}
          </Button>
        </Show>
      </footer>
    </form>
  );
}
