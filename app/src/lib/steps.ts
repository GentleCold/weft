// The steps of a turn: the thoughts, the tool calls and the permission
// requests already answered, between what the user said and what the agent
// answers. A run of them reads as one line. What a sub-agent says and does
// is no step of the turn: it is shown inside the call that started it.

import { t } from "../strings";
import type { Item, Question, ToolKind } from "../proto";
import { ownPrompt } from "./history";
import { lowerBound } from "./list";

/** The summary and inspectable steps of a continuous run, excluding nested calls. */
export interface Run {
  id: string;
  start: number;
  end: number;
  thought: boolean;
  /** Only rows with something to inspect need a place in the pager. */
  positions: number[];
  /** How many calls of each kind of tool, in the order the kinds first came up. */
  tools: [ToolKind, number][];
}

export const STEP_PAGE = 40;
export type StepPage = number | "latest" | "closed";

/** Follow the live run's newest steps until the reader picks a page. */
export function firstStep(total: number, page: StepPage): number {
  const last = Math.max(0, total - STEP_PAGE);
  return page === "closed" ? -1 : typeof page === "number" ? Math.min(page, last) : last;
}

/** A companion is still a separate answer on the wire. Never fold a
 * required or private field into an unrelated choice. */
export function questionRows(questions: Question[]) {
  const paired = new Set<number>();
  const rows = questions.map((question, at) => {
    const index = question.other_index;
    const field = index === undefined ? undefined : questions[index];
    if (index !== undefined && Number.isInteger(index) && !paired.has(index) &&
        question.restricted && question.optional && question.options.length && !question.secret &&
        field?.optional && !field.secret && !field.site && !field.multi && !field.restricted && !field.options.length) {
      paired.add(index);
      return { question, at, input: index };
    }
    return { question, at, input: at };
  });
  return rows.filter(({ at }) => !paired.has(at));
}

// A harness may serialize the same question as both prose and choices.
// Keep any extra instructions, ordering and punctuation that differ.
export function questionIntro(prompt: string, questions: Question[]) {
  const text = prompt.trim();
  if (!text) return "";
  if (questions.some((q) => q.other_index !== undefined)) {
    const count = questionRows(questions).length;
    if (text === `The agent has ${count} question${count === 1 ? "" : "s"}.`) return "";
  }
  const lines = text.split(/\r?\n/).map((line) => line.trim().replace(/^[-*] +/, "")).filter(Boolean);
  const fields = questions.flatMap((q) => [q.text.trim(), ...q.options.map((o) => o.label.trim())]);
  if (questions.length === 1 && text === questions[0].text.trim()) return "";
  return lines.length === fields.length && lines.every((line, i) => line === fields[i]) ? "" : text;
}

/** Native guidance is a user message inside the current turn. It carries
 * no checkpoint and marks a prompt without starting a new reply. */
export function startsTurn(item?: Item) {
  return item?.body.kind === "user" && !item.parent && item.body.route?.mode !== "steer";
}

/** Unresolved requests stay in the conversation, even for a nested tool. */
export function needsReply({ body }: Item): boolean {
  if (body.kind === "permission" && body.proposal?.action === "remote") {
    return false;
  }
  return (body.kind === "permission" && body.chosen === null) || (body.kind === "question" && body.answers === null);
}

/** Completed edits have a single home below the conversation. Keep live
 * activity, failures and the calls that own nested work in the transcript. */
export function visibleStep({ body, source_bytes }: Item): boolean {
  // Empty completions in older transcripts are stream placeholders. A
  // live row can still receive deltas and an excerpt can omit the text.
  if (body.kind === "agent") return !body.done || !!source_bytes || /\S/.test(body.text);
  if (body.kind === "permission" && body.proposal?.action === "remote") {
    return body.proposal.record.ticket.request.kind !== "exec";
  }
  return body.kind !== "tool" || body.tool !== "edit" || !body.diffs.length || !!body.agent ||
    body.status !== "done" && body.status !== "inactive";
}

/** A permission request is a step once it is answered: until then it is the
 *  thing to look at. */
function isStep({ body, parent }: Item): boolean {
  if (parent) return false;
  if (body.kind === "tool") {
    return !body.agent && body.tool !== "skill" && body.status !== "background" && !body.diffs.length;
  }
  return body.kind === "thought" ||
    (body.kind === "permission" && body.chosen !== null && body.proposal?.action !== "remote");
}

type Block = (number | Run)[];
const BLOCK = 128;

/** Render coordinates stay absolute even when only a suffix is resident. */
const at = <T extends Item>(all: readonly T[], ord: number) => all[ord - all[0].ord];

function increment(run: Run, tool: ToolKind, amount: number) {
  const count = run.tools.find(([kind]) => kind === tool);
  if (count) count[1] += amount;
  else run.tools.push([tool, amount]);
}

function newRun(item: Item): Run {
  return { id: item.id, start: item.ord, end: item.ord, thought: false, positions: [], tools: [] };
}

function append(block: Block, item: Item, launcher: boolean) {
  if (launcher || !isStep(item)) {
    block.push(item.ord);
    return;
  }
  let run = block.at(-1);
  if (typeof run !== "object") {
    run = newRun(item);
    block.push(run);
  }
  run.end = item.ord;
  const { body } = item;
  if (body.kind !== "tool" || body.label || body.task) {
    run.positions.push(item.ord);
  }
  if (body.kind === "thought") run.thought = true;
  if (body.kind === "tool") increment(run, body.tool, 1);
}

// Live and historical windows index rows in order. Until the launcher is
// resident, keep its child standalone without changing the item's identity.
function parentOf(item: Item | undefined, ords: ReadonlyMap<string, number>) {
  if (!item?.parent || needsReply(item)) return;
  const owner = ords.get(item.parent);
  if (owner !== undefined && owner < item.ord) return item.parent;
}

export function activeAgent(item: Item) {
  return !item.parent && runningAgent(item);
}

export function runningAgent({ body }: Item) {
  return body.kind === "tool" && !!body.agent && (body.status === "running" || body.status === "background");
}

export function isAnswer(item?: Item): item is Item & { body: Extract<Item["body"], { kind: "agent" }> } {
  return item?.body.kind === "agent" && !item.parent && visibleStep(item);
}

function include(positions: number[], ord: number, present = true) {
  if (!positions.length || positions[positions.length - 1] < ord) {
    if (present) positions.push(ord);
    return;
  }
  const at = lowerBound(positions, ord);
  if (positions[at] === ord) {
    if (!present) positions.splice(at, 1);
  } else if (present) positions.splice(at, 0, ord);
}

// All folded calls share one stack. Only the newest running call supplies
// its icon and label, even when calls finish out of order.
class LiveTools {
  private running: number[] = [];
  private calls: number[] = [];

  update(item: Item, present: boolean) {
    const { body, ord } = item;
    if (body.kind !== "tool") return;
    include(this.calls, ord, present);
    if (body.status === "running") include(this.running, ord, present);
  }

  cut(end: number) {
    this.running.length = lowerBound(this.running, end);
    this.calls.length = lowerBound(this.calls, end);
  }

  activity(item: (ord: number) => Item, first = 0, group = first) {
    // A concurrent call may still be running before the latest progress message.
    const active = this.running.at(-1);
    const earlier = active !== undefined && active >= first && active < group;
    const count = earlier ? this.running.length - lowerBound(this.running, first)
      : this.calls.length - lowerBound(this.calls, Math.max(first, group));
    if (!count) return;
    const latest = active !== undefined && active >= first ? item(active) : undefined;
    const call = latest?.body.kind === "tool"
      ? { id: latest.id, tool: latest.body.tool, label: latest.body.label, earlier } : undefined;
    return { count, call };
  }
}

export type ToolActivity = NonNullable<ReturnType<LiveTools["activity"]>>;

// Keep anonymous calls out of the detail pager. Their absolute positions
// let completion, rewind and reparenting update just the affected counts.
class ChildIndex {
  positions: number[] = [];
  live = new LiveTools();
  calls = new Map<ToolKind, number[]>();

  update(item: Item, present: boolean, launcher: boolean) {
    const { body, ord } = item;
    const tool = body.kind === "tool" && !body.agent && !body.diffs.length && body.tool !== "skill" &&
      body.status !== "background" ? body : undefined;
    const compact = tool && !tool.label && !tool.task;
    if (compact) {
      const list = this.calls.get(tool.tool) ?? [];
      include(list, ord, present);
      if (list.length) this.calls.set(tool.tool, list);
      else this.calls.delete(tool.tool);
    }
    include(this.positions, ord, present && (!compact || launcher));
    if (tool) this.live.update(item, present);
    return compact;
  }

  cut(end: number) {
    for (const [kind, list] of this.calls) {
      list.length = lowerBound(list, end);
      if (!list.length) this.calls.delete(kind);
    }
    this.positions.length = lowerBound(this.positions, end);
    this.live.cut(end);
  }
}

export interface ChildPage<T> {
  last: number;
  active: ToolActivity | undefined;
  tools: [ToolKind, number][];
  positions: readonly number[];
  item: (ord: number) => T;
  position: (id: string) => number | undefined;
}

/** Summarize steps on arrival. Editing an earlier row invalidates just
 * one block. Pages break at standalone rows, never inside a run. */
export class StepIndex {
  private blocks = new Map<number, Block>();
  private children = new Map<string, ChildIndex>();
  private compact = new Map<number, ChildIndex>();
  readonly agents: number[] = [];
  readonly prompts: number[] = [];
  private answers: number[] = [];
  private live = new LiveTools();
  private rows: number[] = [];
  private foldable = new Set<number>();

  put(item: Item, old: Item | undefined, ords: ReadonlyMap<string, number>) {
    const previous = parentOf(old, ords);
    const parent = parentOf(item, ords);
    const before = old && previous && visibleStep(old) ? previous : undefined;
    const after = parent && visibleStep(item) ? parent : undefined;
    const ord = item.ord;
    // Streaming a child's prose changes no positions or tool counts.
    const reindex = before !== after || old?.body.kind === "tool" || item.body.kind === "tool";
    if (reindex && before && old) {
      const group = this.children.get(before)!;
      if (group.update(old, false, false)) this.compact.delete(ord);
      if (before !== after && !group.positions.length && !group.calls.size) this.forget(before, ords);
    }
    if (reindex && after) {
      let group = this.children.get(after);
      if (!group) {
        group = new ChildIndex();
        this.children.set(after, group);
        const owner = ords.get(after)!;
        if (this.foldable.has(owner)) include(this.rows, owner);
        // A previously anonymous tool can acquire a nested conversation.
        const outer = this.compact.get(owner);
        if (outer) include(outer.positions, owner);
        this.invalidate(owner);
      }
      if (group.update(item, true, this.children.has(item.id))) this.compact.set(ord, group);
    }
    const key = Math.floor(ord / BLOCK);
    if (!old && !(ord % BLOCK)) this.blocks.set(key, []);
    // Nested rows never contribute to a top-level block, even when hidden.
    if (parent && (!old || previous)) return;
    const step = isStep(item);
    if (old && this.foldable.has(ord)) this.live.update(old, false);
    if (step) {
      this.live.update(item, true);
      this.foldable.add(ord);
    } else if (old) this.foldable.delete(ord);
    include(this.rows, ord, !parent && (!step || this.children.has(item.id)) && visibleStep(item));
    if (ownPrompt(item) !== ownPrompt(old)) include(this.prompts, ord, ownPrompt(item));
    if (item.body.kind === "tool" || old?.body.kind === "tool") include(this.agents, ord, activeAgent(item));
    const answer = isAnswer(item);
    if (answer !== isAnswer(old)) include(this.answers, ord, answer);

    if (old) return this.invalidate(ord);
    const block = this.blocks.get(key);
    if (block) append(block, item, this.children.has(item.id));
  }

  private invalidate(ord?: number) {
    if (ord !== undefined) this.blocks.delete(Math.floor(ord / BLOCK));
  }

  private forget(id: string, ords: ReadonlyMap<string, number>) {
    this.children.delete(id);
    const owner = ords.get(id);
    if (owner !== undefined) {
      if (this.foldable.has(owner)) include(this.rows, owner, false);
      const outer = this.compact.get(owner);
      if (outer) include(outer.positions, owner, false);
    }
    this.invalidate(owner);
  }

  cut(len: number, ords: ReadonlyMap<string, number>) {
    for (const ord of this.compact.keys()) if (ord >= len) this.compact.delete(ord);
    for (const [id, group] of this.children) {
      group.cut(len);
      if (!group.positions.length && !group.calls.size) this.forget(id, ords);
    }
    for (const ord of this.foldable) if (ord >= len) this.foldable.delete(ord);
    this.rows.length = lowerBound(this.rows, len);
    this.answers.length = lowerBound(this.answers, len);
    this.prompts.length = lowerBound(this.prompts, len);
    this.agents.length = lowerBound(this.agents, len);
    this.live.cut(len);
    for (const key of this.blocks.keys()) if (key >= Math.floor(len / BLOCK)) this.blocks.delete(key);
  }

  // Answers, edits, questions and sub-agent cards can all fill a long turn.
  boundary(first: number, at: number, next?: number) {
    const span = 24;
    const base = lowerBound(this.rows, first);
    if (next === undefined) {
      const last = lowerBound(this.rows, at + 1) - 1 - base;
      return last < span ? first : this.rows[base + Math.floor(last / span) * span];
    }
    const count = lowerBound(this.rows, at) - base;
    const index = base + Math.max(1, Math.ceil(count / span)) * span;
    return Math.min(next, this.rows[index] ?? next);
  }

  // A tool can outlive the page on which it started.
  toolActivity(first: number, item: (ord: number) => Item, group?: number) {
    return this.live.activity(item, first, group);
  }

  lastAnswer(before: number) {
    return this.answers[lowerBound(this.answers, before) - 1];
  }

  preview(all: readonly Item[], from: number, to: number) {
    for (let i = lowerBound(this.answers, from); i < this.answers.length && this.answers[i] < to; i++) {
      const { body } = at(all, this.answers[i]);
      if (body.kind !== "agent") continue;
      const preview = body.text.slice(0, 240).trim();
      if (preview) return preview;
    }
    return "";
  }

  // An open card reads at most one page. Even a closed card can show its
  // last child without loading thousands of tool bodies through the store.
  inside<T extends Item>(all: readonly T[], ords: ReadonlyMap<string, number>) {
    const item = (ord: number) => at(all, ord);
    const position = (id: string) => ords.get(id);
    return (parent: string): ChildPage<T> | undefined => {
      const group = this.children.get(parent);
      if (!group) return;
      const activity = group.live.activity(item);
      const active = activity?.call ? activity : undefined;
      const tools = [...group.calls].sort((a, b) => a[1][0] - b[1][0])
        .map(([kind, list]): [ToolKind, number] => [kind, list.length]);
      let last = group.positions.at(-1) ?? -1;
      for (const list of group.calls.values()) last = Math.max(last, list[list.length - 1]);
      return { positions: group.positions, item, position, active, tools, last };
    };
  }

  page<T extends Item>(all: readonly T[], from: number, to: number) {
    const items: T[] = [];
    const parts = new Map<number, Run>();
    const start = all[0]?.ord ?? 0;
    from = Math.max(from, start);
    to = Math.min(to, start + all.length);
    for (let key = Math.floor(from / BLOCK); key * BLOCK < to; key++) {
      let block = this.blocks.get(key);
      if (!block) {
        block = [];
        this.blocks.set(key, block);
        const end = Math.min(all.length, (key + 1) * BLOCK - start);
        for (let i = Math.max(0, key * BLOCK - start); i < end; i++) {
          const item = all[i];
          // Only standalone children (orphans and open forms) belong in this block.
          if (item.parent && this.rows[lowerBound(this.rows, item.ord)] !== item.ord) continue;
          append(block, item, this.children.has(item.id));
        }
      }
      for (const entry of block) {
        const ord = typeof entry === "number" ? entry : entry.start;
        if (ord < from || ord >= to) continue;
        const item = all[ord - start];
        if (typeof entry !== "number") parts.set(ord, entry);
        else if (!visibleStep(item)) continue;
        items.push(item);
      }
    }
    return { items, parts };
  }
}

/** Join adjacent block fragments until a visible message or card interrupts the run.
 * Include steps omitted from the DOM so search can reveal any page of a run. */
export function stepRuns(items: readonly Item[], parts: ReadonlyMap<number, Run>) {
  const runs: Run[] = [];
  let run: Run | undefined;
  for (const item of items) {
    const part = parts.get(item.ord);
    if (!part) {
      run = undefined;
      continue;
    }
    if (!run) {
      run = newRun(item);
      runs.push(run);
    }
    run.end = part.end;
    run.thought ||= part.thought;
    run.positions.push(...part.positions);
    for (const [tool, count] of part.tools) increment(run, tool, count);
  }
  const ends = runs.map((run) => run.end);
  return {
    current: run,
    // After a progress message only outstanding calls belong in the status line.
    activityFrom: run?.start ?? Infinity,
    get(ord: number) {
      const found = runs[lowerBound(ends, ord)];
      if (found?.start === ord) return found;
      const positions = found?.positions;
      return positions?.[lowerBound(positions, ord)] === ord ? found : undefined;
    },
  };
}

/** Codex often sends a Markdown heading as the first line of a summary.
 * Keep the rest as plain text, including any literal operators or code. */
export function thoughtTitle(text: string) {
  const line = text.trimStart().split(/[\r\n]/, 1)[0].trimEnd().replace(/^#{1,6}[ \t]+/, "");
  const bold = /^(\*\*|__)(\S(?:.*\S)?)\1$/.exec(line);
  return bold && !bold[2].includes(bold[1]) ? bold[2] : line;
}

/** One line for what an item is, as a call shows of the last thing made inside it. */
export function briefOf({ body }: Item): string {
  if (body.kind === "tool") return body.label || t.item.tools[body.tool];
  if (body.kind === "thought") return thoughtTitle(body.text);
  if (body.kind === "agent") return body.text.trim().split("\n", 1)[0];
  return "";
}
