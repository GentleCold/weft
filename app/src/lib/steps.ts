// The steps of a turn: the thoughts, the tool calls and the permission
// requests already answered, between what the user said and what the agent
// answers. A run of them reads as one line. What a sub-agent says and does
// is no step of the turn: it is shown inside the call that started it.

import type { Item, ToolKind } from "../proto";

/** Consecutive steps, from the item at position `start` in the session to
 *  the one at `end`. */
export interface Run {
  start: number;
  end: number;
  /** How many calls of each kind of tool, in the order the kinds first came up. */
  tools: [ToolKind, number][];
  failed: number;
}

/** A permission request is a step once it is answered: until then it is the
 *  thing to look at. */
function isStep({ body }: Item): boolean {
  return (body.kind === "tool" && !body.agent_path && !body.diffs.length) || body.kind === "thought" ||
    (body.kind === "permission" && body.chosen !== null);
}

/** The run each step in `items` belongs to, by the step's position in the
 *  session. `items` follow each other and begin where a turn does. */
export function stepRuns(items: readonly Item[]): Map<number, Run> {
  const runs = new Map<number, Run>();
  let run: Run | undefined;
  for (const item of items) {
    // Shown inside its call: it neither joins a run nor ends one.
    if (item.parent) continue;
    if (!isStep(item)) {
      run = undefined;
      continue;
    }
    if (!run) run = { start: item.ord, end: item.ord, tools: [], failed: 0 };
    run.end = item.ord;
    runs.set(item.ord, run);
    if (item.body.kind !== "tool") continue;
    const { tool, status } = item.body;
    const count = run.tools.find(([kind]) => kind === tool);
    if (count) count[1]++;
    else run.tools.push([tool, 1]);
    if (status === "failed") run.failed++;
  }
  return runs;
}

/** What was made inside each call, by the call's item id, in order. */
export function insideCalls<T extends Item>(items: readonly T[]): Map<string, T[]> {
  const inside = new Map<string, T[]>();
  for (const item of items) {
    if (!item.parent) continue;
    const held = inside.get(item.parent);
    if (held) held.push(item);
    else inside.set(item.parent, [item]);
  }
  return inside;
}

/** One line for what an item is, as a call shows of the last thing made inside it. */
export function briefOf({ body }: Item): string {
  if (body.kind === "tool") return body.title;
  if (body.kind === "agent" || body.kind === "thought") return body.text.trim().split("\n", 1)[0];
  return "";
}
