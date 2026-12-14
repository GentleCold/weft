// Terminals: shells on the machines sessions run on. A shell belongs to its
// machine's daemon and runs on while no device shows it; this module follows
// the ones this device shows, over the connections sessions.ts keeps. A
// screen holds a terminal's output up to a position, and after a break in
// the connection asks for what came after it.

import { untrack } from "solid-js";

import { fromBase64, hex } from "../lib/bytes";
import type { ClientToDaemon } from "../proto";
import { targetOf } from "./hub";
import { listen, query, tell } from "./sessions";
import { opened, showView, view } from "./ui";

export interface Size {
  cols: number;
  rows: number;
}

/** What shows a terminal. */
export interface Screen {
  /** What the shell wrote next. With `anew` it does not follow what the
   *  screen holds, and the screen starts over with it. `old` is what was
   *  written before the screen asked: nothing in it waits for an answer. */
  write(bytes: Uint8Array, anew: boolean, old: boolean): void;
  /** The shell is over: with the code it ended with, with why none could be
   *  started, or with neither when no shell runs under the id. */
  ended(code: number | null, error: string | null): void;
}

interface Followed {
  sessionId: string;
  screen: Screen;
  size: Size;
  /** How much of all the shell wrote the screen holds. */
  have: number;
  /** Whether a shell is still to be started under the id. */
  start: boolean;
  /** Whether the daemon was asked and has not answered yet. */
  asked: boolean;
  over: boolean;
}

const followed = new Map<string, Followed>();

function send(held: Followed, message: ClientToDaemon): boolean {
  const target = untrack(() => targetOf(held.sessionId));
  return !!target && tell(target, message);
}

/** Asks the daemon for what the screen does not hold, and for what comes. */
function open(termId: string, held: Followed): void {
  const { sessionId, start, have, size } = held;
  held.asked = send(held, { type: "term_open", session_id: sessionId, term_id: termId, start, ...size, after: have });
}

/** Shows the terminal `termId` of a session on `screen`, which is `size`
 *  large. With `start`, a shell is started under the id when none runs. While
 *  the machine is out of reach the screen waits, and fills when it is back. */
export function follow(termId: string, sessionId: string, size: Size, start: boolean, screen: Screen): void {
  const held: Followed = { sessionId, screen, size, have: 0, start, asked: false, over: false };
  followed.set(termId, held);
  open(termId, held);
}

/** Stops showing a terminal. Its shell runs on. */
export function unfollow(termId: string): void {
  const held = followed.get(termId);
  if (!held) return;
  followed.delete(termId);
  send(held, { type: "term_close", term_id: termId });
}

/** Starts a new shell under the id of one that is over, on a screen that
 *  was emptied. */
export function restart(termId: string): void {
  const held = followed.get(termId);
  if (!held) return;
  Object.assign(held, { have: 0, start: true, over: false });
  open(termId, held);
}

/** Hands a terminal what was typed. */
export function type(termId: string, data: string): void {
  const held = followed.get(termId);
  if (held && !held.over) send(held, { type: "term_input", term_id: termId, data });
}

/** Tells a terminal how large this device shows it. The shell has one size:
 *  that of the device that said so last. */
export function resize(termId: string, size: Size): void {
  const held = followed.get(termId);
  if (!held) return;
  held.size = size;
  if (!held.over) send(held, { type: "term_resize", term_id: termId, ...size });
}

/** Ends a terminal's shell and what runs in it. */
export function end(termId: string): void {
  const held = followed.get(termId);
  if (held) send(held, { type: "term_kill", term_id: termId });
}

listen({
  heard(message) {
    const held = followed.get(message.term_id);
    if (!held) return;
    const old = held.asked;
    held.asked = false;
    held.start = false;
    if (message.type === "term_exit") {
      held.over = true;
      return held.screen.ended(message.code, message.error);
    }
    const bytes = fromBase64(message.data);
    // What the screen holds already is left out; what leaves a gap, or
    // reaches back before what it holds, starts the screen over.
    const known = held.have - message.offset;
    const follows = known >= 0 && known <= bytes.length;
    held.have = message.offset + bytes.length;
    if (!follows) held.screen.write(bytes, true, old);
    else if (known < bytes.length) held.screen.write(bytes.subarray(known), false, old);
  },
  online(machineId) {
    for (const [termId, held] of followed) {
      if (!held.over && untrack(() => targetOf(held.sessionId))?.machineId === machineId) open(termId, held);
    }
  },
});

/** Opens a terminal of a session that was not there before. */
export function newTerminal(sessionId: string): void {
  const termId = hex(crypto.getRandomValues(new Uint8Array(16)));
  view({ kind: "terminal", sessionId, termId, start: true });
}

/** Shows the terminals of a session: the ones that run on its machine, or a
 *  new one when none does. */
export async function showTerminals(sessionId: string): Promise<void> {
  const asked = query(sessionId, { kind: "terminals" }, "terminals");
  const running = await asked.then((reply) => reply.terminals).catch(() => undefined);
  // A machine that did not say: the one this device has open is the one meant.
  const mine = untrack(opened).filter((one) => one.kind === "terminal" && one.sessionId === sessionId);
  const had = mine.at(-1);
  if (running?.length) for (const { id } of running) view({ kind: "terminal", sessionId, termId: id, start: false });
  else if (had && !running) showView(had);
  else newTerminal(sessionId);
}
