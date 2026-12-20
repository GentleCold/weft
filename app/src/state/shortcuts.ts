import { EFFORTS, type Choice, type Cli, type Preset, type Session } from "../proto";
import { isNative, shortcut } from "../lib/slash";
import { t } from "../strings";
import { projectOf, tuneSession } from "./hub";
import { modelEfforts } from "./sessions";
import { newTerminal } from "./terminals";
import { openWakes } from "./thread";
import { setDialog, showPanel, switchRun } from "./ui";

export function issue(cli: Cli, text: string, files: boolean, announced?: Choice[]) {
  if (!text.startsWith("/")) return;
  const [name, args] = text.split(/\s+/, 2);
  if (name.startsWith("/cli:")) {
    if (cli === "codex" || !/^\/cli:(?!__)[\p{L}\p{N}_.:-]{1,96}$/u.test(name)) return t.command.unavailable;
    if (files) return t.command.noFiles;
  }
  if (files && (shortcut(cli, text) ||
      isNative(cli, name, announced) && !(name === "/plan" && cli !== "agy"))) {
    return t.command.noFiles;
  }
  if (cli === "claude" && ["/doctor", "/color", "/focus", "/reload-plugins"].includes(name)) {
    return t.command.terminalOnly;
  }
  if (name === "/plan" && !args && cli !== "agy") return t.command.planTask;
  if (cli === "codex" && args && ["/compact", "/ps", "/status", "/hooks", "/permissions"].includes(name)) return t.command.noArgs(name.slice(1));
}

interface Composer {
  session: Session;
  preset?: Preset;
  onRename(title?: string): void;
  onFork(): boolean;
}

/** Return a problem without consuming the draft. No command arguments
 *  are ever passed to a terminal, an installer or an authentication flow. */
export function runShortcut(command: NonNullable<ReturnType<typeof shortcut>>, props: Composer): string | undefined {
  const { name, args } = command;
  const { session, preset } = props;
  if (!preset || session.archived) return t.command.unavailable;
  const project = projectOf(session);
  if (!project) return t.command.unavailable;
  if (args && name !== "effort" && name !== "rename" && name !== "model") return t.command.noArgs(name);
  if ((name === "model" || name === "rename") && (args.length > 512 || /[\r\n\0]/.test(args))) {
    return t.command.singleLine;
  }
  switch (name) {
    case "clear": case "new": setDialog({ kind: "fresh", thread: { ...session } }); break;
    case "resume": setDialog({ kind: "local", project, preset, choice: { preset_id: preset.id,
      provider_id: session.provider_id, model: session.model, effort: session.effort } }); break;
    case "usage": case "search": setDialog({ kind: name }); break;
    case "login": case "settings": setDialog({ kind: "settings", machineId: preset.machine_id }); break;
    case "context": case "memory": showPanel("memory"); break;
    case "files": case "tree": showPanel(name); break;
    case "diff": showPanel("git"); break;
    case "skills": case "mcp": case "plugins":
      showPanel("extensions", name === "skills" ? "skill" : name === "plugins" ? "plugin" : "mcp");
      break;
    case "wake": openWakes(session.id); break;
    case "model": switchRun(session, args || undefined); break;
    case "terminal": newTerminal(preset.machine_id, session.cwd); break;
    case "rename": props.onRename(args || undefined); break;
    case "fork": if (!props.onFork()) return t.command.noPoint; break;
    case "effort": {
      const levels = preset.cli === "agy" ? modelEfforts(session)?.levels ?? [] : EFFORTS[preset.cli];
      const next = levels.find((value) => value === args);
      if (!next) return levels.length ? t.command.levels(levels) : t.command.unavailable;
      tuneSession(session.id, next);
      break;
    }
  }
}
