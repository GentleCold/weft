// Create a project, a directory on a machine, or rename one.

import { createEffect, createMemo, createSignal, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { reasonOf } from "../lib/format";
import { byId } from "../lib/list";
import { baseName } from "../lib/paths";
import type { DirEntry, Project } from "../proto";
import { deleteProject, hub, saveProject, targetOfMachine } from "../state/hub";
import { ask } from "../state/sessions";
import { confirm } from "../state/ui";
import { t } from "../strings";
import { type Choice, Combo, Select } from "./pick";
import { Button, Dialog, Field } from "./ui";
import { TransferForm } from "./TransferForm";

/** How many directories the list offers at once. */
const OFFERED = 80;
/** Where the last name of a typed path begins: after its last separator. */
function lastPart(path: string): number {
  return Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1;
}

export function ProjectDialog(props: { project: Project | null; machineId?: string; onClose: () => void }): JSX.Element {
  // The form starts from the project as it is now, or from the first
  // machine that is online, and does not follow later changes.
  const start = untrack(() => {
    const project = props.project;
    const machine = hub.machines.find((entry) => entry.online) ?? hub.machines[0];
    const machineId = project?.machine_id ?? props.machineId ?? machine?.id ?? "";
    return {
      id: project?.id ?? null,
      name: project?.name ?? "",
      machineId,
      cwd: project?.cwd ?? "~/",
    };
  });
  const editing = start.id !== null;
  const [moving, setMoving] = createSignal(false);

  const [name, setName] = createSignal(start.name);
  const [machineId, setMachineId] = createSignal(start.machineId);
  const [cwd, setCwd] = createSignal(start.cwd);
  // The directory whose entries are held, on which machine, and why there
  // are none when the machine could not list it.
  const [listed, setListed] = createSignal<{ key: string; entries: DirEntry[]; problem: string } | null>(null);

  const machine = createMemo(() => byId(hub.machines, machineId()));
  const parent = () => cwd().slice(0, lastPart(cwd()));
  // The machine lists the directory that holds what is being typed.
  createEffect(
    () => ((editing && !moving()) || !parent() ? "" : `${machineId()}\n${parent()}`),
    (key) => {
      if (!key) return;
      const [machine, path] = key.split("\n");
      const target = untrack(() => targetOfMachine(machine));
      if (!target) return;
      ask(target, { kind: "list_dir", path }, "dir")
        .then((reply) => setListed({ key, entries: reply.entries, problem: "" }))
        .catch((error) => setListed({ key, entries: [], problem: reasonOf(error) }));
    },
  );
  const current = () => {
    const held = listed();
    return held?.key === `${machineId()}\n${parent()}` ? held : null;
  };
  const choices = createMemo((): Choice[] => {
    const typed = cwd().slice(lastPart(cwd())).toLowerCase();
    const separator = parent().includes("\\") && !parent().includes("/") ? "\\" : "/";
    return (current()?.entries ?? [])
      .filter((entry) => entry.dir && entry.name.toLowerCase().startsWith(typed))
      // Hidden directories show once a dot is typed.
      .filter((entry) => typed.startsWith(".") || !entry.name.startsWith("."))
      .slice(0, OFFERED)
      .map((entry) => ({ value: `${parent()}${entry.name}${separator}`, label: entry.name, icon: "folder" }));
  });
  const cwdHint = () => machine()?.online ? t.project.cwdHint : t.project.cwdOffline;
  const [problem, setProblem] = createSignal("");
  const [saving, setSaving] = createSignal(false);
  const disabled = () => saving() || !machineId() || !cwd().trim() || hub.status !== "online" ||
    (!editing && !machine()?.online);
  const destinations = () => byId(hub.machines, start.machineId)?.endpoint?.isolated ? [] :
    hub.machines.filter((entry) => entry.online && !entry.endpoint?.isolated && entry.id !== start.machineId);
  const enter = () => {
    setMachineId(destinations()[0]?.id ?? "");
    setCwd(`~/${baseName(start.cwd)}`);
    setMoving(true);
  };
  const submit = async (event: SubmitEvent) => {
    event.preventDefault();
    if (disabled()) return;
    const project = { id: start.id, name: name().trim(), machine_id: machineId(), cwd: cwd().trim() };
    const pairing = hub.pairing;
    setProblem("");
    setSaving(true);
    let ready = false;
    try {
      if (!editing) {
        const target = targetOfMachine(project.machine_id);
        if (!target) throw new Error(t.link.machineOffline);
        if (machine()?.ensure_directory) {
          const reply = await ask(target, { kind: "ensure_directory", path: project.cwd }, "directory_ready");
          project.cwd = reply.path;
        } else {
          await ask(target, { kind: "list_dir", path: project.cwd }, "dir")
            .catch(() => { throw new Error(t.project.legacyDirectory); });
        }
        ready = true;
      }
      if (pairing !== hub.pairing) throw new Error(t.link.hubOffline);
      await saveProject(project);
      props.onClose();
    } catch (error) {
      const message = reasonOf(error);
      setProblem(message === "invalid project path" ? t.project.badPath :
        message === "project path contains a file" ? t.project.pathFile :
        message === "project path permission denied" ? t.project.denied :
        ready ? t.project.saveFailed : message);
    } finally {
      setSaving(false);
    }
  };
  const remove = async () => {
    if (!start.id || !(await confirm(t.project.deleteConfirm, t.project.delete))) return;
    deleteProject(start.id);
    props.onClose();
  };

  return (
    <Dialog title={moving() ? t.project.migrate : editing ? t.project.edit : t.project.create} onClose={props.onClose}>
      <Show when={moving()}>
        <TransferForm project={props.project!} onClose={props.onClose} machineId={machineId()} cwd={cwd()} name={name()}>
          <Field label={t.project.destination}>
            <Select value={machineId()} options={destinations().map((entry) => ({
              value: entry.id, label: entry.name, note: entry.os,
            }))} onChange={setMachineId} placeholder={t.project.otherMachine} />
          </Field>
          <Field label={t.project.newDirectory} hint={current()?.problem || t.project.newHint}>
            <Combo value={cwd()} choices={choices()} onInput={setCwd} filter={false} descend mono required />
          </Field>
        </TransferForm>
      </Show>
      <Show when={!moving()}>
        <form class="form" onSubmit={submit}>
          <Field label={t.project.machine}>
            <Select
              value={machineId()}
              options={hub.machines.map((entry) => ({
                value: entry.id,
                label: entry.name,
                note: entry.online ? entry.os : t.settings.offline,
              }))}
              onChange={setMachineId}
              disabled={editing || saving()}
              placeholder={t.settings.noMachines}
            />
          </Field>
          <Field label={t.project.cwd} hint={editing ? undefined : cwdHint()}>
            <Show when={!editing} fallback={<input class="mono" value={cwd()} disabled />}>
              <Combo disabled={saving()} value={cwd()} choices={choices()} onInput={setCwd} filter={false} descend mono required />
            </Show>
          </Field>
          <Field label={t.project.name}>
            <input
              disabled={saving()} value={name()}
              placeholder={baseName(cwd()) || t.project.name}
              onInput={(event) => setName(event.currentTarget.value)}
            />
          </Field>
          <Show when={problem()}><p class="problem" role="alert">{problem()}</p></Show>
          <Show when={editing && destinations().length > 0}>
            <Button disabled={saving()} onClick={enter}>{t.project.migrate}</Button>
          </Show>
          <footer class="form-foot">
            <Show when={editing}>
              <Button kind="danger" onClick={remove}>
                {t.project.delete}
              </Button>
            </Show>
            <span class="grow" />
            <Button onClick={props.onClose}>{t.common.cancel}</Button>
            <Button kind="primary" type="submit" disabled={disabled()}>
              {saving() && !editing ? t.project.creating : t.project.save}
            </Button>
          </footer>
        </form>
      </Show>
    </Dialog>
  );
}
