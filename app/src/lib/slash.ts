// Resolve shortcuts from a fixed vocabulary. The daemon can suggest a
// spelling and description, never a client action or a shell command.
import { EFFORTS, type Cli, type Extension, type Item, type SlashCommand } from "../proto";
import { t } from "../strings";
import type { IconName } from "./icons";

const local = {
  new: "fresh", resume: "history", fork: "fork", rename: "edit", model: "shuttle", effort: "bolt",
  diff: "delta", files: "clip", tree: "folder", context: "context", skills: "extension", mcp: "network",
  plugins: "extension", wake: "wake", usage: "usage", settings: "sliders", terminal: "terminal",
  search: "search", login: "lock", help: "question", memory: "context", clear: "fresh",
} satisfies Record<keyof typeof t.command.local, IconName>;
type Local = keyof typeof local;

const c = t.command;
const core = { goal: c.goal, compact: c.compact, plan: c.plan };
const native = {
  codex: { ...core, goal: c.codexGoal, review: c.review, ps: c.ps,
    status: c.codexStatus, hooks: c.hooks, permissions: c.permissions },
  claude: { ...core, review: c.nativeReview, usage: c.usage, context: c.context,
    model: c.nativeModel, effort: c.nativeEffort, mcp: c.nativeMcp },
  agy: { ...core, usage: c.usage, schedule: c.nativeSchedule },
} as const;
const aliases = new Map<string, Local>([
  ["reset", "clear"], ["name", "rename"], ["status", "settings"], ["git", "diff"], ["plugin", "plugins"],
]);

const owns = (cli: Cli, name: string) => Object.hasOwn(native[cli], name);

export function isNative(cli: Cli, name: string, announced?: SlashCommand[]) {
  return owns(cli, name.slice(1)) || !!announced?.some((choice) => choice.label === name);
}

/** Keep the native spelling in drafts, history and the queue. Only the
 *  composer and the message view replace its first separator with a label. */
export function planTask(text: string): string | undefined {
  const prefix = /^\s*\/plan\s/.exec(text);
  return prefix ? text.slice(prefix[0].length) : undefined;
}

/** Keep the literal /cli: spelling in drafts and history. */
export function planCommand(cli: Cli, text: string) {
  return /^\s*\/plan(?=\s|$)/.test(text) || cli === "agy" && /^\/cli:plan(?=\s|$)/.test(text);
}

/** A long turn can open without its prompt or with only an excerpt.
 * The daemon prefixes routed messages before they reach the harness. */
export function canGuide(cli: Cli, row?: Item) {
  if (!row || row.source_bytes || row.body.kind !== "user" || !row.body.active) return false;
  const { route, text } = row.body;
  return route?.source != null || route?.wake_at !== undefined || !planCommand(cli, text);
}

/** Keep commands, including a manually typed /plan, in their own mode.
 *  A slash alone or the first component of an absolute path stays editable. */
export function planPrompt(cli: Cli, text: string, announced?: SlashCommand[]): string {
  const input = text.trimStart();
  const token = /^\/[^/\s]+(?=\s|$)/.exec(input)?.[0];
  if (token && (token.startsWith("/cli:") ||
      shortcut(cli, input) || isNative(cli, token, announced))) return text;
  return "/plan " + text;
}

export function shortcut(cli: Cli, text: string) {
  if (!text.startsWith("/")) return;
  const token = /^\/([a-z-]+)(?=\s|$)/.exec(text)?.[1];
  if (!token || owns(cli, token)) return;
  const name = aliases.get(token) ?? (Object.hasOwn(local, token) ? token as Local : undefined);
  if (name) return { name, args: text.slice(token.length + 1).trim() };
}

interface Suggestion {
  value: string;
  label: string;
  note: string;
  icon: IconName;
}

function row(value: string, note: string, icon: IconName): Suggestion {
  return { value, label: value, note, icon };
}

export function slashMenu(cli: Cli, announced: SlashCommand[] | undefined, extensions: Extension[] | undefined,
  levels = cli === "agy" ? [] : EFFORTS[cli]) {
  const items = new Map<string, Suggestion>();
  const add = (choice: Suggestion) => {
    if (choice.value === "/plan") return;
    if (!items.has(choice.value)) items.set(choice.value, choice);
  };
  add(row("/new", c.local.new, "fresh"));
  for (const [name, note] of Object.entries(native[cli])) add(row("/" + name, note, "shuttle"));
  for (const name of Object.keys(local) as Local[]) {
    if (name === "effort" && !levels.length || owns(cli, name)) continue;
    add(row("/" + name, c.local[name], local[name]));
  }
  // Local and built-in choices are safe to show before checking the inventory.
  if (cli === "claude" && !extensions) return [...items.values()];
  // The daemon lists resolved harness skills before shared fallbacks.
  // Keep the active definition even if a CLI still announces the old one.
  const definitions = new Map<string, Extension>();
  const plugins = new Map<string, boolean>();
  const restricted = new Set<string>();
  const enabled = (item: Extension) => item.enabled && !item.disabled_by_cli;
  for (const item of extensions ?? []) {
    if (item.kind === "plugin") plugins.set(item.name, plugins.get(item.name) || enabled(item));
    if (item.kind !== "skill" && item.kind !== "command") continue;
    if (cli === "claude" && (!enabled(item) || item.user_invocable === false)) {
      for (const alias of item.aliases ?? []) restricted.add(alias);
    }
    const previous = definitions.get(item.name);
    const local = cli === "claude" && previous?.source === "shared" && item.source !== "shared";
    if (!previous || enabled(item) && (!enabled(previous) || local)) definitions.set(item.name, item);
  }
  const hidden = (label: string) => {
    if (cli === "agy") {
      const skill = definitions.get(label.slice(1));
      return !!skill && !enabled(skill);
    }
    if (cli !== "claude") return false;
    const name = label.slice(1);
    const item = definitions.get(name);
    if (item) return !enabled(item) || item.user_invocable === false;
    if (restricted.has(name)) return true;
    // A disabled plugin may not have an install path to enumerate.
    const colon = name.indexOf(":");
    return colon > 0 && plugins.get(name.slice(0, colon)) === false;
  };
  const command = (label: string, note: string, icon: IconName) => {
    // A remote command cannot silently replace a local action. The
    // explicit spelling survives history recall, copying and offline sends.
    if (label === "/btw" || label === "/note") return;
    if (hidden(label)) return;
    if (shortcut(cli, label) || label.startsWith("/cli:")) {
      if (cli === "codex") return;
      if (["/new", "/reset", "/clear"].includes(label) && cli === "claude" && icon === "shuttle") return;
      add(row("/cli:" + label.slice(1), t.cli[cli] + " · " + (note || label), icon));
    } else add(row(label, note, icon));
  };
  for (const item of announced ?? []) {
    if (item.alias_of && hidden(item.alias_of)) continue;
    command(item.label, item.description, "shuttle");
  }
  for (const item of definitions.values()) {
    if (!enabled(item) || !/^[\p{L}\p{N}_:.~-]{1,96}$/u.test(item.name) || item.name.startsWith("__")) continue;
    const call = (cli === "codex" ? "$" : "/") + item.name;
    command(call, item.description, "extension");
  }
  return [...items.values()];
}

/** Only complete fixed choices. Free-form tasks stay in the editor. */
export function completion(cli: Cli, text: string): string | null {
  text = text.trimStart().replace(/^／/, "/");
  if (text[0] !== "/") return null;
  if (/^\/[^\s/]*$/.test(text)) return text.toLowerCase();
  if (cli === "codex" && /^\/(?:goal|review|effort) [a-z]*$/.test(text)) return text;
  if (cli === "agy" && /^\/effort [a-z]*$/.test(text)) return text;
  return null;
}

export function suggestions(menu: Suggestion[], typed: string, levels = EFFORTS.codex): Suggestion[] {
  const [name, part] = typed.split(" ");
  if (part !== undefined) {
    const choices = name === "/goal" ? Object.entries(c.goalAction) :
      name === "/review" ? [["base", c.reviewBase], ["commit", c.reviewCommit]] :
      levels.map((level) => [level, t.chat.effort]);
    return choices.filter(([key]) => key.startsWith(part)).map(([key, note]) => row(name + " " + key, note, "shuttle"));
  }
  const starts: Suggestion[] = [];
  const other: Suggestion[] = [];
  const query = name.slice(1);
  for (const item of menu) {
    const call = item.value.slice(1).toLowerCase();
    if (call.startsWith(query)) starts.push(item);
    else if (call.includes(query) || item.note.toLowerCase().includes(query)) other.push(item);
  }
  return starts.concat(other);
}
