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

/** How many directories the list offers at once. */
const OFFERED = 80;
/** The value of "no bots" among the projects to take bots from. */
const NONE = "";

/** Where the last name of a typed path begins: after its last separator. */
function lastPart(path: string): number {
  return Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1;
}

export function ProjectDialog(props: { project: Project | null; onClose: () => void }): JSX.Element {
  // The form starts from the project as it is now, or from the first
  // machine that is online, and does not follow later changes.
  const start = untrack(() => {
    const project = props.project;
    const machine = hub.machines.find((entry) => entry.online) ?? hub.machines[0];
    const machineId = project?.machine_id ?? machine?.id ?? "";
    // A new project brings the bots of the newest one on the same machine.
    const model = [...hub.projects].reverse().find((entry) => entry.machine_id === machineId);
    return {
      id: project?.id ?? null,
      name: project?.name ?? "",
      machineId,
      cwd: project?.cwd ?? "~/",
      botsFrom: model?.id ?? NONE,
    };
  });
  const editing = start.id !== null;

  const [name, setName] = createSignal(start.name);
  const [machineId, setMachineId] = createSignal(start.machineId);
  const [cwd, setCwd] = createSignal(start.cwd);
  const [botsFrom, setBotsFrom] = createSignal(start.botsFrom);
  // The directory whose entries are held, on which machine, and why there
  // are none when the machine could not list it.
  const [listed, setListed] = createSignal<{ key: string; entries: DirEntry[]; problem: string } | null>(null);

  const machine = createMemo(() => byId(hub.machines, machineId()));
  const parent = () => cwd().slice(0, lastPart(cwd()));
  // The machine lists the directory that holds what is being typed.
  createEffect(
    () => (editing || !parent() ? "" : `${machineId()}\n${parent()}`),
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
  const cwdHint = () => current()?.problem || (machine()?.online ? t.project.cwdHint : t.project.cwdOffline);
  const sources = createMemo((): Choice[] => [
    { value: NONE, label: t.project.noBots },
    ...hub.projects.map((entry) => ({
      value: entry.id,
      label: entry.name,
      note: t.project.botCount(hub.bots.filter((bot) => bot.project_id === entry.id).length),
    })),
  ]);

  const submit = (event: SubmitEvent) => {
    event.preventDefault();
    const where = cwd().trim();
    // A directory is named without the separator the list leaves at its end.
    const dir = where.length > 1 ? where.replace(/[\\/]+$/, "") || where : where;
    saveProject({ id: start.id, name: name().trim(), machine_id: machineId(), cwd: dir }, botsFrom() || null);
    props.onClose();
  };
  const remove = async () => {
    if (!start.id || !(await confirm(t.project.deleteConfirm, t.project.delete))) return;
    deleteProject(start.id);
    props.onClose();
  };

  return (
    <Dialog title={editing ? t.project.edit : t.project.create} onClose={props.onClose}>
      <form class="form" onSubmit={submit}>
        <Field label={t.project.machine} hint={editing ? t.project.fixedHint : undefined}>
          <Select
            value={machineId()}
            options={hub.machines.map((entry) => ({
              value: entry.id,
              label: entry.name,
              note: entry.online ? entry.os : t.settings.offline,
            }))}
            onChange={setMachineId}
            disabled={editing}
            placeholder={t.settings.noMachines}
          />
        </Field>
        <Field label={t.project.cwd} hint={editing ? undefined : cwdHint()}>
          <Show when={!editing} fallback={<input class="mono" value={cwd()} disabled />}>
            <Combo value={cwd()} choices={choices()} onInput={setCwd} filter={false} descend mono required />
          </Show>
        </Field>
        <Field label={t.project.name}>
          <input
            value={name()}
            placeholder={baseName(cwd()) || t.project.name}
            onInput={(event) => setName(event.currentTarget.value)}
          />
        </Field>
        <Show when={!editing && hub.projects.length > 0}>
          <Field label={t.project.bots} hint={t.project.botsHint}>
            <Select value={botsFrom()} options={sources()} onChange={setBotsFrom} />
          </Field>
        </Show>
        <footer class="form-foot">
          <Show when={editing}>
            <Button kind="danger" onClick={remove}>
              {t.project.delete}
            </Button>
          </Show>
          <span class="grow" />
          <Button onClick={props.onClose}>{t.common.cancel}</Button>
          <Button kind="primary" type="submit" disabled={!machineId()}>
            {t.project.save}
          </Button>
        </footer>
      </form>
    </Dialog>
  );
}
