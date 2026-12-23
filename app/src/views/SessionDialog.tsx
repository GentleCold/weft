import { createEffect, createMemo, createSignal, onCleanup, onSettled, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { threadChoices } from "../lib/accounts";
import { createLoad } from "../lib/load";
import { newer } from "../lib/update";
import { checkoutKey } from "../lib/paths";
import { projectName } from "../lib/names";
import { reasonOf } from "../lib/format";
import { byId } from "../lib/list";
import { EFFORTS, type Effort, type Preset, type Project, type ProviderInfo, type Session } from "../proto";
import { hasUnfinishedAnswers } from "../state/answers";
import {
  continueSession, createSession, executing, hub, machineOf, sessionOf, targetOfMachine, tuneSession,
} from "../state/hub";
import { profiles } from "../state/profiles";
import { outbox } from "../state/outbox";
import { ask, content, modelEfforts } from "../state/sessions";
import { fold, fromPane, isFolded, select, setDialog } from "../state/ui";
import { t } from "../strings";
import { Select } from "./pick";
import { AccountQuota } from "./AccountQuota";
import { ModelPicker } from "./ModelPicker";
import { Button, Dialog, Field, Segmented } from "./ui";

function switchWarning(thread: Session, effortOnly = false) {
  const live = sessionOf(thread.id);
  if (!live || live.run_id !== thread.run_id || live.archive_revision !== thread.archive_revision) {
    return t.session.moved;
  }
  if (live.archived) return t.side.readOnly;
  if (live.needs_access) return t.chat.restricted;
  // Effort is captured on send. Tuning it keeps the same run and queue.
  if (effortOnly) return "";
  const view = content.views[thread.id];
  return executing(live) || view?.queue.length || view?.state === "running" || view?.state === "needs_input" ||
    outbox.saving.some((entry) => entry.sessionId === thread.id) ||
    outbox.list.some((entry) => entry.sessionId === thread.id && !entry.failed) || hasUnfinishedAnswers(thread.id)
    ? t.session.freshWait : "";
}

export function FreshSession(props: { thread: Session; onClose: () => void }): JSX.Element {
  const thread = untrack(() => props.thread);
  const [saving, setSaving] = createSignal(false);
  const [problem, setProblem] = createSignal("");
  const warning = () => {
    const machine = machineOf(byId(hub.presets, thread.preset_id));
    if (!machine?.online || hub.status !== "online") return t.link.machineOffline;
    // Earlier daemons accept an unchanged continuation but resume its checkpoint.
    if (machine.version !== "0.1.14" && !newer(machine.version, "0.1.14")) return t.session.freshUpdate;
    return switchWarning(thread);
  };
  const start = async () => {
    if (saving() || warning()) return;
    setSaving(true);
    setProblem("");
    try {
      await continueSession(thread, thread.preset_id, thread.model, thread.project_id, null,
        thread.worktree ? thread.id : null, sessionOf(thread.id)?.effort ?? undefined, thread.provider_id);
      props.onClose();
    } catch (error) {
      setProblem(t.session.switchFailed(reasonOf(error)));
      setSaving(false);
    }
  };
  return (
    <Dialog compact title={t.session.freshTitle} onClose={props.onClose}>
      <div class="form">
        <p>{t.session.freshExplain}</p>
        <p class="muted">{t.session.freshLinks}</p>
        <Show when={!saving() && (warning() || problem())}>
          {(text) => <p role="alert" class="problem">{text()}</p>}
        </Show>
        <footer class="form-foot">
          <Button onClick={props.onClose}>{t.common.cancel}</Button>
          <Button kind="primary" disabled={saving() || !!warning()} onClick={start}>
            {saving() ? t.session.switching : t.session.fresh}
          </Button>
        </footer>
      </div>
    </Dialog>
  );
}

export function SessionDialog(props: {
  model?: string; preset?: Preset; project: Project; thread?: Session; onClose: () => void;
}): JSX.Element {
  const { thread, machine, preferred } = untrack(() => {
    const machine = props.project.machine_id;
    const saved = byId(hub.machines, machine)?.thread_defaults;
    const preferred = threadChoices(machine, hub.presets, hub.sessions, props.thread, saved);
    return { thread: props.thread, machine, preferred };
  });
  const registered = () => byId(hub.machines, machine)?.endpoint;
  const projects = createMemo(() => hub.projects.filter((p) => p.machine_id === machine));
  const [projectId, setProject] = createSignal(untrack(() => props.project.id));
  const project = () => byId(projects(), projectId());
  const [providers, setProviders] = createSignal<ProviderInfo[]>([]);
  const [providersLoaded, setLoaded] = createSignal(false);
  const [loadError, providerError] = createSignal("");
  const loadProviders = async () => {
    providerError("");
    try {
      const result = await profiles(machine, { action: "list" }, "profiles");
      if (!closed) { setProviders(result.providers); setLoaded(true); }
    } catch (error) {
      if (!closed) providerError(reasonOf(error));
    }
  };
  onSettled(() => { void loadProviders(); });
  const presets = createMemo(() => {
    const installed = byId(hub.machines, machine)?.clis;
    const available = new Map(hub.presets.filter((p) =>
      p.machine_id === machine && installed?.includes(p.cli)).map((p) => [p.id, p]));
    return preferred.order.flatMap((id) => available.get(id) ?? []);
  });
  const harnesses = createMemo(() => [...new Set(presets().map((p) => p.cli))]);
  const requested = untrack(() => thread?.preset_id ?? props.preset?.id);
  const initial = untrack(() => byId(presets(), requested)?.id ??
    presets().find((one) => one.cli === props.preset?.cli)?.id ?? presets()[0]?.id);
  const changed = !!requested && requested !== initial;
  const [presetId, setPresetId] = createSignal(initial);
  const chosen = () => byId(presets(), presetId());
  const [provider, setProvider] = createSignal(thread && !changed ? thread.provider_id : preferred.provider(initial));
  const [model, setModel] = createSignal(untrack(() => changed ? "" : props.model ?? preferred.model(initial, provider()) ?? ""));
  const missing = () => !!provider() && !providers().some((one) => one.id === provider());
  const accounts = () => [
    { value: "", label: chosen()?.env_id ? t.session.environment : t.settings.machineDefault },
    ...(missing() ? [{ value: provider()!, label: t.preset.provider + " · " + provider()!.slice(-6) }] : []),
    ...providers().map((one) => ({ value: one.id, label: one.name, note: one.base_url })),
  ];
  const defaultEffort = (p?: Preset) => {
    if (!p || !EFFORTS[p.cli].length) return;
    if (thread && p.cli === byId(presets(), thread.preset_id)?.cli) return thread.effort ?? undefined;
    if (p.cli === "agy") return;
    return preferred.effort(p.id) ?? p.last_effort ?? (p.cli === "codex" ? "xhigh" : "high");
  };
  const [effort, setEffort] = createSignal<Effort | undefined>(untrack(() => defaultEffort(chosen())));
  const sameModel = () => thread && presetId() === thread.preset_id && provider() === thread.provider_id &&
    (model().trim() || null) === thread.model;
  const live = () => thread && sameModel() ? modelEfforts(thread) : undefined;
  const levels = () => {
    const cli = chosen()?.cli;
    return cli === "agy" ? live()?.levels ?? [] : cli ? EFFORTS[cli] : [];
  };
  const selectedEffort = () => chosen()?.cli === "agy" && !sameModel() ? undefined : effort();
  const choose = (id: string, source?: string) => {
    if (id === presetId() && source === provider()) return;
    const next = byId(presets(), id);
    if (!next) return;
    if (next.cli !== chosen()?.cli) setEffort(defaultEffort(next));
    setPresetId(id);
    setProvider(source);
    setModel(preferred.model(id, source) ?? "");
  };
  const trees = createMemo(() => {
    const sessions = hub.sessions;
    const id = projectId();
    return untrack(() => {
      const choices = new Map<string, Session>();
      for (const s of sessions) {
        if (s.project_id !== id || !s.worktree || s.archived || s.needs_access) continue;
        const key = checkoutKey(s.cwd);
        if (!choices.has(key) || s.id === thread?.id) choices.set(key, s);
      }
      return [...choices.values()];
    });
  });
  const supportsDiscovery = () => {
    const host = byId(hub.machines, machine);
    return host?.worktree_discovery && hub.features.includes("worktree_discovery");
  };
  const discover = () => supportsDiscovery() && byId(hub.machines, machine)?.online ? project()?.id : undefined;
  const scan = createLoad(async (_, signal) => {
    const target = targetOfMachine(machine);
    const project_id = discover();
    if (!target || !project_id) throw new Error(t.link.machineOffline);
    const { entries, restored } = await ask(target, { kind: "worktrees", project_id }, "worktrees", signal);
    return { project_id, entries: [...entries, ...restored], at: Date.now() };
  }, { clearOnError: true });
  createEffect(discover, (id) => {
    if (id) scan.reload();
    return scan.cancel;
  });
  const [tree, setTree] = createSignal(thread?.worktree ? thread.id : "");
  const [branch, setBranch] = createSignal("");
  const discovered = createMemo(() => {
    const result = scan.data();
    return result && result.project_id === discover() ? result.entries : undefined;
  });
  const matches = (cwd: string | undefined, bound: string) =>
    cwd !== undefined && checkoutKey(cwd) === checkoutKey(bound);
  const choices = createMemo(() => {
    const entries = discovered();
    // Settings can retain the current revision without moving it. Every
    // other choice needs a fresh identity on discovery-capable machines.
    const options = trees().filter((s) => s.id === thread?.id || !supportsDiscovery()).map((s) => ({
      value: s.id, label: s.id === thread?.id ? t.session.current + " · " + s.worktree : s.worktree!,
      note: s.cwd,
    }));
    for (const { branch, cwd, stamp } of entries ?? []) {
      if (thread && thread.project_id === projectId() && thread.worktree === branch && matches(cwd, thread.cwd)) continue;
      options.push({ value: "branch:" + stamp, label: branch, note: cwd });
    }
    return options;
  });
  const existing = createMemo(() => discovered()?.find((entry) => tree() === "branch:" + entry.stamp));
  const checkoutChoice = () => {
    const found = existing();
    return found && { branch: found.branch, stamp: found.stamp };
  };
  const reuse = () => byId(trees(), tree());
  // Changing settings retains the exact live revision, even while Git is
  // offline or the checkout is detached. Only a location change needs Git.
  const retaining = () => !!thread?.worktree && tree() === thread.id && projectId() === thread.project_id;
  const sharedTree = () => {
    const choice = existing() ?? discovered()?.find((entry) => matches(entry.cwd, reuse()?.cwd ?? ""));
    const cwd = choice?.root ?? reuse()?.cwd;
    if (!cwd) return false;
    const root = checkoutKey(cwd);
    return hub.sessions.some((s) => {
      if (s.id === thread?.id || s.archived || s.needs_access) return false;
      if (byId(hub.presets, s.preset_id)?.machine_id !== machine) return false;
      const path = checkoutKey(s.cwd);
      return path === root || !!choice && path.startsWith(root + "/");
    });
  };
  const [saving, setSaving] = createSignal(false);
  const [problem, setProblem] = createSignal("");
  const warning = () => {
    if (!project()) return t.project.unavailable;
    if (!chosen()) return t.preset.failed;
    if (missing() && providersLoaded()) return t.settings.unavailableProvider;
    if (tree() && tree() !== "new" && !scan.busy() && !choices().some((c) => c.value === tree())) {
      return t.session.treeGone;
    }
    if (!thread) return "";
    const level = selectedEffort();
    if (chosen()?.cli === "agy" && level && !levels().includes(level)) return t.chat.unavailableEffort;
    return switchWarning(thread, unchanged());
  };
  const unchanged = () => !!thread && thread.project_id === projectId() &&
    sameModel() && matches(reuse()?.cwd ?? project()?.cwd, thread.cwd) &&
    tree() !== "new" && !existing();
  const disabled = () => saving() || missing() || !!warning() || (unchanged() && effort() === (thread?.effort ?? undefined)) ||
    (tree() === "new" ? !branch().trim() :
      !!tree() && !retaining() && supportsDiscovery() && (scan.busy() || !discovered()));

  let closed = false;
  onCleanup(() => { closed = true; });
  const submit = async (event: SubmitEvent) => {
    event.preventDefault();
    if (disabled() || !registered()) return;
    const destination = projectId();
    const current = fromPane();
    if (thread && unchanged()) {
      const error = tuneSession(thread.id, effort() ?? null);
      if (error) setProblem(error);
      else props.onClose();
      return;
    }
    const preset = chosen()!.id;
    const level = selectedEffort();
    const checkout = tree() === "new" ? branch().trim() : null;
    const selection = model().trim() || null;
    const shared = checkoutChoice() ?? reuse()?.id ?? null;
    setSaving(true);
    setProblem("");
    try {
      const id = thread
        ? await continueSession(thread, preset, selection, destination, checkout, shared, level, provider())
        : await createSession(preset, destination, checkout, selection, shared, level, provider());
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
                <strong>
                  <Show when={hub.machines.length > 1}>{byId(hub.machines, machine)?.name} · </Show>
                  {projectName(props.project)}
                </strong><code>{props.project.cwd}</code>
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
                  const next = presets().find((one) => one.cli === cli);
                  if (next) choose(next.id, preferred.provider(next.id));
                }} />
            </Field>
            <Show when={changed}><p role="status" class="muted">{t.session.checkAccount}</p></Show>
            <Field label={t.session.preset}>
              <Select value={provider() ?? ""} disabled={saving()} options={accounts()}
                onChange={(value) => choose(presetId(), value || undefined)} />
            </Field>
            <Show when={!provider() && !preset().env_id && project() && (!tree() || reuse() || existing()) &&
              machineOf(preset())}>
              {(host) => <AccountQuota machine={host()} cli={preset().cli} project={projectId()}
                worktree={reuse()?.id} checkout={checkoutChoice()} />}
            </Show>
            <Show when={loadError()}>{(message) =>
              <p role="alert" class="problem">{message()} <button type="button" class="link"
                disabled={saving()} onClick={loadProviders}>{t.settings.retry}</button></p>}
            </Show>
            <Field label={t.chat.model}>
              <ModelPicker machine={machine} value={model()} cli={preset().cli} provider={provider()}
                preset={presetId()} project={projectId()} defaultModel={preferred.model(presetId(), provider())}
                disabled={saving()} onChange={setModel} />
            </Field>
            <Show when={levels().length || preset().cli === "agy" && sameModel() && (thread?.effort || effort())} fallback={
              <Show when={preset().cli === "agy"}>
                <p class="muted">{sameModel() && thread && content.views[thread.id]?.activeModel
                  ? t.chat.fixedEffort : t.chat.detectEffort}</p>
              </Show>
            }>
              <Field label={t.chat.effort} hint={thread ? t.chat.tuneHint : undefined}>
                <Select value={effort() ?? ""} placeholder={effort()} disabled={saving()}
                  options={[
                    ...(!effort() || preset().cli === "agy" ? [{ value: "", label: t.chat.cliModel,
                      note: !effort() ? live()?.current ?? undefined : undefined }] : []),
                    ...levels().map((value) => ({ value, label: value })),
                  ]}
                  onChange={(value) => setEffort(value ? value as Effort : undefined)} />
              </Field>
            </Show>
            <Field label={t.session.checkout} hint={supportsDiscovery() && !discover() ? t.link.machineOffline :
              scan.busy() ? t.session.scanning :
              sharedTree() ? t.session.reuse : undefined}>
              <Select value={tree()} disabled={saving()} placeholder={t.session.pickTree}
                onOpen={() => {
                  if (discover() && !scan.busy() && Date.now() - (scan.data()?.at ?? 0) > 3000) scan.reload();
                }}
                find={discover() || choices().length > 6 ? t.session.pickTree : undefined}
                options={[
                  { value: "", label: t.session.direct, note: project()?.cwd },
                  { value: "new", label: t.session.newCheckout },
                  ...choices(),
                ]} onChange={setTree} />
            </Field>
            <Show when={discover() && scan.problem()}>
              <p role="alert" class="problem">{t.session.scanFailed} <button type="button" class="link"
                disabled={saving()} onClick={scan.reload}>{t.settings.retry}</button></p>
            </Show>
            <Show when={tree() === "new"}>
              <Field label={t.session.branch}>
                <input class="mono" required disabled={saving()} value={branch()} autocapitalize="off" spellcheck={false}
                  onInput={(event) => setBranch(event.currentTarget.value)} />
              </Field>
            </Show>
            <Show when={!saving() && (problem() || warning())} fallback={
              <Show when={thread && !unchanged()}><p class="muted">{t.session.explain}</p></Show>
            }>{(issue) => <p class="problem" role="alert">{issue()}</p>}</Show>
            <footer class="form-foot">
              <Show when={!thread}>
                <Button disabled={saving() || missing()} onClick={() => setDialog({
                  kind: "local", preset: preset(), project: props.project,
                  choice: { preset_id: presetId(), provider_id: provider(), model: model().trim() || null,
                    effort: selectedEffort() ?? null },
                })}>
                  {t.local.open}
                </Button>
              </Show>
              <span class="grow" />
              <Button onClick={props.onClose}>{t.common.cancel}</Button>
              <Button kind="primary" type="submit" disabled={!!disabled()}>
                {thread ? saving() ? t.session.switching : unchanged() ? t.session.saveEffort : t.session.switch
                  : saving() ? t.session.creating : t.session.create}
              </Button>
            </footer>
          </form>
        )}</Show>
      </Show>
    </Dialog>
  );
}
