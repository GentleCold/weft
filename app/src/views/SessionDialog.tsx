import { createMemo, createSignal, onCleanup, onSettled, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { accountChoices } from "../lib/accounts";
import { projectName } from "../lib/names";
import { reasonOf } from "../lib/format";
import { byId } from "../lib/list";
import { EFFORTS, type Effort, type Preset, type Project, type ProviderInfo, type Session } from "../proto";
import { hasUnfinishedAnswers } from "../state/answers";
import { continueSession, createSession, executing, hub, sessionOf, tuneSession, useAccount } from "../state/hub";
import { profiles } from "../state/profiles";
import { outbox } from "../state/outbox";
import { content } from "../state/sessions";
import { fold, fromPane, isFolded, select, setDialog } from "../state/ui";
import { t } from "../strings";
import { Select } from "./pick";
import { ModelPicker } from "./PresetForm";
import { Button, Dialog, Field, Segmented } from "./ui";

export function SessionDialog(props: {
  model?: string; preset?: Preset; project: Project; thread?: Session; onClose: () => void;
}): JSX.Element {
  const { thread, machine, preferred } = untrack(() => {
    const machine = props.project.machine_id;
    // The last choice on each harness comes first. Take one snapshot so
    // incoming messages cannot reorder the form under a pointer.
    const recent = new Map<string, number>();
    for (const s of hub.sessions) recent.set(s.preset_id, Math.max(s.updated_at, recent.get(s.preset_id) ?? 0));
    const preferred = hub.presets.filter((p) => p.machine_id === machine);
    preferred.sort((a, b) => (recent.get(b.id) ?? 0) - (recent.get(a.id) ?? 0));
    return { thread: props.thread, machine, preferred: preferred.map((p) => p.id) };
  });
  const registered = () => byId(hub.machines, machine)?.endpoint;
  const projects = createMemo(() => hub.projects.filter((p) => p.machine_id === machine));
  const [projectId, setProject] = createSignal(untrack(() => props.project.id));
  const project = () => byId(projects(), projectId());
  const [providers, setProviders] = createSignal<ProviderInfo[]>([]);
  const [loadError, providerError] = createSignal("");
  const loadProviders = async () => {
    providerError("");
    try {
      const result = await profiles(machine, { action: "list" }, "profiles");
      if (!closed) setProviders(result.providers);
    } catch (error) {
      if (!closed) providerError(reasonOf(error));
    }
  };
  onSettled(() => { void loadProviders(); });
  const initial = untrack(() => thread?.preset_id ?? props.preset?.id ?? preferred[0]);
  const presets = createMemo(() => {
    const available = new Map(hub.presets.filter((p) => p.machine_id === machine).map((p) => [p.id, p]));
    const ordered = preferred.flatMap((id) => available.get(id) ?? []);
    return accountChoices(machine, byId(hub.machines, machine)?.clis ?? [], ordered, providers(), initial);
  });
  const harnesses = createMemo(() => [...new Set(presets().map((p) => p.cli))]);
  const [presetId, setPresetId] = createSignal(untrack(() => initial ?? presets()[0]?.id));
  const chosen = () => byId(presets(), presetId());
  const peers = () => presets().filter((p) => p.cli === chosen()?.cli);
  const label = (p: Preset) => {
    const provider = providers().find((one) => one.id === p.provider_id);
    if (p.native_auth) return p.env_id ? t.settings.account(p.name, p.id) : t.settings.machineDefault;
    const name = provider?.name ?? t.settings.account(t.preset.provider, p.provider_id ?? p.id);
    return p.env_id ? t.settings.account(name, p.id) : name;
  };
  const [model, setModel] = createSignal(untrack(() => props.model ?? (thread ? thread.model : chosen()?.model) ?? ""));
  const defaultEffort = (p?: Preset) => {
    if (!p || !EFFORTS[p.cli].length) return;
    if (thread && p.cli === byId(presets(), thread.preset_id)?.cli) return thread.effort ?? undefined;
    return p.last_effort ?? (p.cli === "codex" ? "xhigh" : "high");
  };
  const [effort, setEffort] = createSignal<Effort | undefined>(untrack(() => defaultEffort(chosen())));
  const choose = (id: string) => {
    if (id === presetId()) return;
    const next = byId(presets(), id);
    if (!next) return;
    if (next.cli !== chosen()?.cli) setEffort(defaultEffort(next));
    setPresetId(id);
    setModel((thread && id === thread.preset_id ? thread.model : next.model) ?? "");
  };
  const trees = createMemo(() => {
    const sessions = hub.sessions;
    const id = projectId();
    return untrack(() => {
      const choices = new Map<string, Session>();
      for (const s of sessions) {
        if (s.project_id !== id || !s.worktree || s.archived || s.needs_access) continue;
        if (!choices.has(s.cwd) || s.id === thread?.id) choices.set(s.cwd, s);
      }
      return [...choices.values()];
    });
  });
  const [tree, setTree] = createSignal(thread?.worktree ? thread.id : "");
  const [branch, setBranch] = createSignal("");
  const reuse = () => byId(trees(), tree());
  const [saving, setSaving] = createSignal(false);
  const [problem, setProblem] = createSignal("");
  const warning = () => {
    if (!project()) return t.project.unavailable;
    if (!chosen()) return t.preset.failed;
    if (!thread) return "";
    const live = sessionOf(thread.id);
    if (!live || live.run_id !== thread.run_id || live.archive_revision !== thread.archive_revision) return t.session.moved;
    if (live.archived) return t.side.readOnly;
    const view = content.views[thread.id];
    return executing(live) || view?.queue.length || view?.state === "running" || view?.state === "needs_input" ||
      outbox.list.some((entry) => entry.sessionId === thread.id && !entry.failed) || hasUnfinishedAnswers(thread.id)
      ? t.session.wait : "";
  };
  const unchanged = () => thread && thread.project_id === projectId() && presetId() === thread.preset_id &&
    (model().trim() || null) === thread.model && (reuse()?.cwd ?? project()?.cwd) === thread.cwd &&
    tree() !== "new";
  const disabled = () => saving() || !!warning() || (unchanged() && effort() === (thread?.effort ?? undefined)) ||
    (tree() === "new" ? !branch().trim() : !!tree() && !reuse());

  let closed = false;
  onCleanup(() => { closed = true; });
  const submit = async (event: SubmitEvent) => {
    event.preventDefault();
    if (disabled() || !registered()) return;
    const destination = projectId();
    const current = fromPane();
    if (thread && unchanged()) {
      tuneSession(thread.id, effort() ?? null);
      props.onClose();
      return;
    }
    const account = chosen()!;
    const level = effort();
    const checkout = tree() === "new" ? branch().trim() : null;
    const selection = model().trim() || null;
    const shared = reuse()?.id ?? null;
    setSaving(true);
    setProblem("");
    try {
      const pairing = hub.pairing;
      const preset = account.id.startsWith("+")
        ? await useAccount(machine, account.cli, account.provider_id) : account.id;
      if (closed) return;
      if (hub.pairing !== pairing || warning()) throw new Error(warning() || t.link.hubOffline);
      const id = thread
        ? await continueSession(thread, preset, selection, destination, checkout, shared, level)
        : await createSession(preset, destination, checkout, selection, shared, level);
      if (closed) return;
      if (isFolded(destination)) fold(destination);
      if (!thread && current()) select(id);
      props.onClose();
    } catch (error) {
      setProblem((thread ? t.session.switchFailed : t.session.failed)(reasonOf(error)));
      setSaving(false);
    }
  };

  return (
    <Dialog title={thread ? t.session.change : t.session.title} onClose={props.onClose}>
      <Show when={registered()} fallback={<p class="form" role="status">{t.link.detached}</p>}>
        <Show when={chosen()} fallback={
          <div class="form"><p>{t.side.noPresets}</p>
            <Button kind="primary" onClick={() => setDialog({ kind: "settings", machineId: machine })}>
              {t.side.newPreset}
            </Button>
          </div>
        }>{(preset) => (
          <form class="form run-choice" onSubmit={submit}>
            <Show when={thread} fallback={
              <div class="session-directory">
                <strong>{projectName(props.project)}</strong><code>{props.project.cwd}</code>
              </div>
            }>
              <Field label={t.session.location}>
                <Select value={projectId()} find={t.session.selectProject} disabled={saving()}
                  options={projects().map((one) => ({ value: one.id, label: projectName(one), note: one.cwd }))}
                  onChange={(id) => {
                    setProject(id);
                    setTree(id === thread?.project_id && thread.worktree ? thread.id : "");
                    setBranch("");
                  }} />
              </Field>
            </Show>
            <Field label={t.preset.cli}>
              <Segmented label={t.preset.cli} value={preset().cli} disabled={saving()}
                options={harnesses().map((value) => ({ value, label: t.cli[value] }))}
                onChange={(cli) => {
                  const all = presets().filter((p) => p.cli === cli);
                  const current = chosen()!;
                  const same = all.find((p) => !p.env_id && !current.env_id &&
                    p.native_auth === current.native_auth && p.provider_id === current.provider_id);
                  const fallback = all.find((p) => p.native_auth && !p.env_id);
                  choose((same ?? fallback ?? all[0]).id);
                }} />
            </Field>
            <Field label={t.session.preset}>
              <Select value={preset().id} disabled={saving()} options={peers().map((entry) => ({
                value: entry.id, label: label(entry),
                note: providers().find((p) => p.id === entry.provider_id)?.base_url,
              }))} onChange={choose} />
            </Field>
            <Show when={loadError()}>{(message) =>
              <p role="alert" class="problem">{message()} <button type="button" class="link"
                disabled={saving()} onClick={loadProviders}>{t.settings.retry}</button></p>}
            </Show>
            <Field label={t.chat.model}>
              <ModelPicker machine={machine} value={model()} provider={preset().provider_id}
                defaultModel={preset().model} disabled={saving()} onChange={setModel} />
            </Field>
            <Show when={EFFORTS[preset().cli].length}>
              <Field label={t.chat.effort}>
                <Select value={effort() ?? ""} disabled={saving()}
                  options={[
                    ...(!effort() ? [{ value: "", label: t.chat.cliModel }] : []),
                    ...EFFORTS[preset().cli].map((value) => ({ value, label: value })),
                  ]}
                  onChange={(value) => setEffort(value as Effort)} />
              </Field>
            </Show>
            <Field label={t.session.checkout} hint={reuse() && reuse()!.id !== thread?.id ? t.session.reuse : undefined}>
              <Select value={tree()} disabled={saving()} find={trees().length > 6 ? t.session.pickTree : undefined}
                options={[
                  { value: "", label: t.session.direct, note: project()?.cwd },
                  { value: "new", label: t.session.newCheckout },
                  ...trees().map((one) => ({ value: one.id, label: one.worktree!,
                    note: one.id === thread?.id ? t.session.current : one.cwd })),
                ]} onChange={setTree} />
            </Field>
            <Show when={tree() === "new"}>
              <Field label={t.session.branch}>
                <input class="mono" required disabled={saving()} value={branch()} autocapitalize="off" spellcheck={false}
                  onInput={(event) => setBranch(event.currentTarget.value)} />
              </Field>
            </Show>
            <Show when={!saving() && (problem() || warning())} fallback={
              <Show when={thread}><p class="muted">{t.session.explain}</p></Show>
            }>{(issue) => <p class="problem" role="alert">{issue()}</p>}</Show>
            <footer class="form-foot">
              <Show when={!thread && !preset().id.startsWith("+")}>
                <Button disabled={saving()} onClick={() => setDialog({ kind: "local", preset: preset(), project: props.project })}>
                  {t.local.open}
                </Button>
              </Show>
              <span class="grow" />
              <Button onClick={props.onClose}>{t.common.cancel}</Button>
              <Button kind="primary" type="submit" disabled={!!disabled()}>
                {thread ? saving() ? t.session.switching : t.session.switch : saving() ? t.session.creating : t.session.create}
              </Button>
            </footer>
          </form>
        )}</Show>
      </Show>
    </Dialog>
  );
}
