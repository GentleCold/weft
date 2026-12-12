// The steps of a turn: the thoughts, the tool calls and the permission
// requests already answered, between what the user said and what the agent
// answers. A run of them reads as one line.

import type { Item, ToolKind } from "../proto";

/** Consecutive steps, from the item at `start` to the one at `end`. */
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
  return body.kind === "tool" || body.kind === "thought" || (body.kind === "permission" && body.chosen !== null);
}

/** The run each step belongs to, by the step's position. */
export function stepRuns(items: readonly Item[]): Map<number, Run> {
  const runs = new Map<number, Run>();
  let run: Run | undefined;
  items.forEach((item, at) => {
    if (!isStep(item)) return (run = undefined);
    if (!run) run = { start: at, end: at, tools: [], failed: 0 };
    run.end = at;
    runs.set(at, run);
    if (item.body.kind !== "tool") return;
    const { tool, status } = item.body;
    const count = run.tools.find(([kind]) => kind === tool);
    if (count) count[1]++;
    else run.tools.push([tool, 1]);
    if (status === "failed") run.failed++;
  });
  return runs;
}
