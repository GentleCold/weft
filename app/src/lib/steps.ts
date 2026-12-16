// The steps of a turn: the thoughts, the tool calls and the permission
// requests already answered, between what the user said and what the agent
// answers. A run of them reads as one line. What a sub-agent says and does
// is no step of the turn: it is shown inside the call that started it.

import { t } from "../strings";
import type { Item, ToolKind } from "../proto";
import { lowerBound } from "./list";

/** Positions of consecutive steps in the session, excluding nested calls. */
export interface Run {
  id: string;
  positions: number[];
  /** How many calls of each kind of tool, in the order the kinds first came up. */
  tools: [ToolKind, number][];
  failed: number;
}

export const STEP_PAGE = 40;
export type StepPage = number | "latest" | "closed";

/** Follow the live run's newest steps until the reader picks a page. */
export function firstStep(total: number, page: StepPage): number {
  const last = Math.max(0, total - STEP_PAGE);
  return page === "closed" ? -1 : typeof page === "number" ? Math.min(page, last) : last;
}

/** Native guidance is a user message inside the current turn. It carries
 * no checkpoint and never starts a new reply, edit summary or rail mark. */
export function startsTurn(item?: Item) {
  return item?.body.kind === "user" && !item.parent && item.body.route?.mode !== "steer";
}

/** Unresolved requests stay in the conversation, even for a nested tool. */
export function needsReply({ body }: Item): boolean {
  return (body.kind === "permission" && body.chosen === null) || (body.kind === "question" && body.answers === null);
}

/** A permission request is a step once it is answered: until then it is the
 *  thing to look at. */
function isStep({ body }: Item): boolean {
  return (body.kind === "tool" && !body.agent && body.tool !== "skill" && body.status !== "background" && !body.diffs.length) || body.kind === "thought" ||
    (body.kind === "permission" && body.chosen !== null);
}

type Block = (number | Run)[];
const BLOCK = 128;

function increment(run: Run, tool: ToolKind, amount: number) {
  const count = run.tools.find(([kind]) => kind === tool);
  if (count) count[1] += amount;
  else run.tools.push([tool, amount]);
}

function append(block: Block, item: Item, launcher: boolean) {
  if (item.parent && !needsReply(item)) return;
  if (launcher || !isStep(item)) {
    block.push(item.ord);
    return;
  }
  let run = block.at(-1);
  if (typeof run !== "object") {
    run = { id: item.id, positions: [], tools: [], failed: 0 };
    block.push(run);
  }
  run.positions.push(item.ord);
  if (item.body.kind === "tool") {
    increment(run, item.body.tool, 1);
    if (item.body.status === "failed") run.failed++;
  }
}

function parentOf(item?: Item) {
  return item?.parent && !needsReply(item) ? item.parent : undefined;
}

function isAnswer(item?: Item) {
  return item?.body.kind === "agent" && !item.parent;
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

export interface ChildPage<T> {
  positions: readonly number[];
  item: (ord: number) => T;
}

/** Summarize steps on arrival. Editing an earlier row invalidates just
 * one block. Pages break at standalone rows, never inside a run. */
export class StepIndex {
  private blocks: (Block | undefined)[] = [];
  private children = new Map<string, number[]>();
  private answers: number[] = [];
  private rows: number[] = [];
  private foldable = new Set<number>();
  private edits = new Set<number>();
  private nested = new Map<number, number[]>();
  private editedParents = new Map<string, number[]>();
  private pending?: number[] = [];

  put(item: Item, old: Item | undefined, ords: ReadonlyMap<string, number>) {
    const before = parentOf(old);
    const after = parentOf(item);
    const ord = item.ord;
    if (before !== after) {
      if (before) {
        const positions = this.children.get(before)!;
        positions.splice(lowerBound(positions, ord), 1);
        if (!positions.length) this.forget(before, ords);
      }
      if (after) {
        const positions = this.children.get(after);
        if (positions) include(positions, ord);
        else {
          this.children.set(after, [ord]);
          const owner = ords.get(after);
          if (owner !== undefined && this.foldable.has(owner)) include(this.rows, owner, true);
          this.invalidate(owner);
        }
      }
    }
    const step = !after && isStep(item);
    if (step) this.foldable.add(ord);
    else if (old) this.foldable.delete(ord);
    if (!after || old) include(this.rows, ord, !after && (!step || this.children.has(item.id)));
    if (isAnswer(item) !== isAnswer(old)) include(this.answers, ord, isAnswer(item));

    // An edit belongs beside the outermost call that owns it. New children
    // are indexed once. A reparent or rewind can move an entire subtree.
    if (old && (before !== after || old.id !== item.id)) this.pending = undefined;
    if (item.body.kind === "tool" && item.body.diffs.length) {
      if (after && !this.edits.has(ord)) this.pending?.push(ord);
      this.edits.add(ord);
    } else if (old && this.edits.delete(ord) && before) this.pending = undefined;
    if (old) return this.invalidate(ord);
    const at = Math.floor(ord / BLOCK);
    if (!(ord % BLOCK)) this.blocks[at] = [];
    const block = this.blocks[at];
    if (block) append(block, item, this.children.has(item.id));
  }

  private invalidate(ord?: number) {
    if (ord !== undefined) this.blocks[Math.floor(ord / BLOCK)] = undefined;
  }

  private forget(id: string, ords: ReadonlyMap<string, number>) {
    this.children.delete(id);
    const owner = ords.get(id);
    if (owner !== undefined && this.foldable.has(owner)) include(this.rows, owner, false);
    this.invalidate(owner);
  }

  cut(len: number, ords: ReadonlyMap<string, number>) {
    for (const [id, positions] of this.children) {
      positions.length = lowerBound(positions, len);
      if (!positions.length) this.forget(id, ords);
    }
    for (const ord of this.edits) if (ord >= len) this.edits.delete(ord);
    for (const ord of this.foldable) if (ord >= len) this.foldable.delete(ord);
    this.pending = undefined;
    this.rows.length = lowerBound(this.rows, len);
    this.answers.length = lowerBound(this.answers, len);
    this.blocks.length = Math.ceil(len / BLOCK);
    if (len % BLOCK) this.invalidate(len);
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

  lastAnswer(before: number) {
    return this.answers[lowerBound(this.answers, before) - 1];
  }

  preview(all: readonly Item[], from: number, to: number) {
    for (let i = lowerBound(this.answers, from); i < this.answers.length && this.answers[i] < to; i++) {
      const { body } = all[this.answers[i]];
      if (body.kind !== "agent") continue;
      const preview = body.text.slice(0, 240).trim();
      if (preview) return preview;
    }
    return "";
  }

  // An open card reads at most one page. Even a closed card can show its
  // last child without loading thousands of tool bodies through the store.
  inside<T extends Item>(all: readonly T[], visible: readonly T[]) {
    const edited = new Map<number, T>();
    if (this.edits.size) {
      for (const item of visible) if (this.edits.has(item.ord)) edited.set(item.ord, item);
    }
    const item = (ord: number) => edited.get(ord) ?? all[ord];
    return (parent: string): ChildPage<T> | undefined => {
      const listed = this.children.get(parent);
      if (!listed) return;
      const hidden = this.editedParents.get(parent)?.some((ord) => !edited.has(ord));
      const positions = hidden ? listed.filter((ord) => !this.edits.has(ord) || edited.has(ord)) : listed;
      if (positions.length) return { positions, item };
    };
  }

  private indexChildren(all: readonly Item[], ords: ReadonlyMap<string, number>) {
    if (this.pending?.length === 0) return;
    if (!this.pending) {
      this.nested.clear();
      this.editedParents.clear();
    }
    for (const ord of this.pending ?? this.edits) {
      const parent = all[ord].parent;
      if (!parent) continue;
      const direct = this.editedParents.get(parent);
      if (direct) include(direct, ord);
      else this.editedParents.set(parent, [ord]);
      let root = ord;
      while (all[root].parent) {
        const owner = ords.get(all[root].parent!);
        if (owner === undefined || owner >= root) break;
        root = owner;
      }
      if (root === ord) continue;
      const group = this.nested.get(root);
      if (group) include(group, ord);
      else this.nested.set(root, [ord]);
    }
    this.pending = [];
  }

  page<T extends Item>(
    all: readonly T[], from: number, to: number, ords: ReadonlyMap<string, number>, first = from,
  ) {
    this.indexChildren(all, ords);
    // Only a page containing the end of a turn needs its previous edits.
    const earlier: T[] = [];
    if (first < from && this.edits.size) {
      for (let i = lowerBound(this.rows, first); i < this.rows.length && this.rows[i] < from; ++i) {
        const ord = this.rows[i];
        if (this.edits.has(ord)) earlier.push(all[ord]);
        const edits = this.nested.get(ord);
        if (edits) for (const child of edits) earlier.push(all[child]);
      }
    }
    const items: T[] = [];
    const parts = new Map<number, Run>();
    for (let at = Math.floor(from / BLOCK); at * BLOCK < to; at++) {
      let block = this.blocks[at];
      if (!block) {
        this.blocks[at] = block = [];
        const end = Math.min(all.length, (at + 1) * BLOCK);
        for (let i = at * BLOCK; i < end; i++) append(block, all[i], this.children.has(all[i].id));
      }
      for (const entry of block) {
        const ord = typeof entry === "number" ? entry : entry.positions[0];
        if (ord < from || ord >= to) continue;
        if (typeof entry !== "number") parts.set(ord, entry);
        items.push(all[ord]);
        const edits = this.nested.get(ord);
        if (edits) for (const child of edits) items.push(all[child]);
      }
    }
    return { items, parts, earlier };
  }
}

/** Join neighbouring summaries after Git filtering. Lookups include the
 * steps omitted from the DOM so search can reveal any page of a run. */
export function stepRuns(items: readonly Item[], parts: ReadonlyMap<number, Run>) {
  const runs: Run[] = [];
  let run: Run | undefined;
  for (const item of items) {
    if (item.parent && !needsReply(item)) continue;
    const part = parts.get(item.ord);
    if (!part) {
      run = undefined;
      continue;
    }
    if (!run) {
      run = { id: item.id, positions: [], tools: [], failed: 0 };
      runs.push(run);
    }
    run.positions.push(...part.positions);
    for (const [tool, count] of part.tools) increment(run, tool, count);
    run.failed += part.failed;
  }
  const ends = runs.map((run) => run.positions.at(-1)!);
  return {
    get(ord: number) {
      const found = runs[lowerBound(ends, ord)];
      const positions = found?.positions;
      return positions?.[lowerBound(positions, ord)] === ord ? found : undefined;
    },
  };
}

/** One line for what an item is, as a call shows of the last thing made inside it. */
export function briefOf({ body }: Item): string {
  if (body.kind === "tool") return body.label || t.item.tools[body.tool];
  if (body.kind === "agent" || body.kind === "thought") return body.text.trim().split("\n", 1)[0];
  return "";
}
