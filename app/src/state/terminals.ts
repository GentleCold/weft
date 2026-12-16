// Terminals: shells on the machines sessions run on. A shell belongs to its
// machine's daemon and runs on while no device shows it; this module follows
// the ones this device shows, over the connections sessions.ts keeps. A
// screen holds a terminal's output up to a position, and after a break in
// the connection asks for what came after it.

import { untrack } from "solid-js";

import { fromBase64, hex, utf8 } from "../lib/bytes";
import { PROMPT_LIMIT, type CliLogin, type ClientToDaemon, type Terminal, type TermPhase } from "../proto";
import { targetOfMachine } from "./hub";
import { closeStream, content, listen, openStream, tell, terminalInput } from "./sessions";
import { lastShell, replaceView, showView, view, type Viewing } from "./ui";

export interface Size {
  cols: number;
  rows: number;
}

/** What shows a terminal. */
export interface Screen {
  /** A new subscription is waiting for a replay, even when already up to date. */
  waiting(): void;
  inputFailed(): void;
  /** A gap in the byte stream resets the emulator before applying the next write. */
  write(bytes: Uint8Array, anew: boolean, phase: TermPhase): void | Promise<void>;
  /** The shell is over: with the code it ended with, with why none could be
   *  started, or with neither when no shell runs under the id. */
  ended(code: number | null, error: string | null): void;
}

interface Followed {
  stream?: number;
  machineId: string;
  cwd: string;
  login?: CliLogin;
  screen: Screen;
  size: Size;
  /** How much of all the shell wrote the screen holds. */
  have: number;
  /** Whether a shell is still to be started under the id. */
  start: boolean;
  phase?: TermPhase;
  input?: { next: string; size: number };
  over: boolean;
}

const followed = new Map<string, Followed>();

function send(held: Followed, message: ClientToDaemon): boolean {
  const target = untrack(() => targetOfMachine(held.machineId));
  return !!target && tell(target, message);
}

/** Asks the daemon for what the screen does not hold, and for what comes. */
function open(termId: string, held: Followed): void {
  const { cwd, start, have, size } = held;
  if (held.input) held.screen.inputFailed();
  held.screen.waiting();
  if (held.stream) closeStream(held.machineId, held.stream);
  const stream = held.stream = openStream(held.machineId);
  held.phase = undefined;
  held.input = undefined;
  send(held, {
    type: "term_open", stream, login: held.login ?? null, cwd, term_id: termId, start, ...size, after: have,
  });
}

export function follow(terminal: Shell, size: Size, screen: Screen): void {
  const { machineId, cwd, termId, start } = terminal;
  const held: Followed = { machineId, cwd, login: terminal.login, screen, size, have: 0, start, over: false };
  followed.set(termId, held);
  open(termId, held);
}

/** Stops showing a terminal. Its shell runs on. */
export function unfollow(termId: string): void {
  const held = followed.get(termId);
  if (!held) return;
  followed.delete(termId);
  if (held.stream) closeStream(held.machineId, held.stream);
  send(held, { type: "term_close", term_id: termId });
}

const newId = () => hex(crypto.getRandomValues(new Uint8Array(16)));

/** Never let a peer resume the output offset of the previous shell. */
export function restart(shell: Shell): void {
  replaceView(shell, { ...shell, termId: newId(), start: true });
}

/** Only the user's explicit interrupt can bypass historical replay. Drop
 * the unfinished paste and any Enter that was waiting behind it. */
export function interrupt(termId: string): boolean {
  const held = followed.get(termId);
  if (!held?.stream || held.over || !held.phase) return false;
  held.input = undefined;
  return send(held, { type: "term_input", term_id: termId, stream: held.stream, data: "\x03" });
}

/** Hands a terminal what was typed. */
export function type(termId: string, data: string): boolean {
  const held = followed.get(termId);
  if (!held?.stream || held.over || !held.phase || held.phase === "replaying") return false;
  if (!held.input && data.length <= 1024) {
    return send(held, { type: "term_input", term_id: termId, stream: held.stream, data });
  }
  const size = data.length > PROMPT_LIMIT ? data.length : utf8.encode(data).length;
  if ((held.input?.size ?? 0) + size > PROMPT_LIMIT) return false;
  const stream = held.stream;
  if (held.input) {
    // A key typed during a paste (in particular Enter) must not overtake
    // it, or run by itself when the previous input failed.
    held.input.next += data;
    held.input.size += size;
    return true;
  }
  const batch = held.input = { next: data, size };
  const current = () => followed.get(termId) === held && held.stream === stream && !held.over &&
    held.input === batch && held.phase !== "replaying";
  const drain = async () => {
    while (current() && batch.next) {
      const { next: text, size } = batch;
      batch.next = "";
      const ok = await terminalInput(held.machineId, { type: "term_input", term_id: termId, stream, data: text }, current)
        .catch(() => false);
      if (!ok) break;
      batch.size -= size;
    }
    if (held.input !== batch) return;
    held.input = undefined;
    if (batch.size && !held.over && followed.get(termId) === held) held.screen.inputFailed();
  };
  void drain();
  return true;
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
export function end(termId: string): boolean {
  const held = followed.get(termId);
  if (!held?.phase || held.over) return false;
  held.input = undefined;
  return send(held, { type: "term_kill", term_id: termId });
}

listen({
  following(machineId) {
    for (const held of followed.values()) if (!held.over && held.machineId === machineId) return true;
    return false;
  },
  heard(machineId, message) {
    const held = followed.get(message.term_id);
    if (!held || machineId !== held.machineId) return;
    if (message.type === "term_input_rejected") {
      if (message.stream !== held.stream || held.over) return;
      held.input = undefined;
      held.screen.inputFailed();
      return open(message.term_id, held);
    }
    held.phase = message.type === "term_output" ? message.phase : undefined;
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
    const { stream } = held;
    const data = follows ? bytes.subarray(known) : bytes;
    const done = data.length || message.phase !== "live" ? held.screen.write(data, !follows, message.phase) : undefined;
    void Promise.resolve(done).then(() => {
      if (stream && followed.get(message.term_id) === held && stream === held.stream && !held.over) {
        send(held, { type: "term_ack", stream, term_id: message.term_id });
      }
    });
  },
  online(machineId) {
    for (const [termId, held] of followed) {
      if (!held.over && held.machineId === machineId) open(termId, held);
    }
  },
});

export type Shell = Extract<Viewing, { kind: "terminal" }>;

export function newTerminal(machineId: string, cwd = "~", login?: CliLogin): void {
  view({ kind: "terminal", machineId, cwd, termId: newId(), start: true, login });
}

export function resumeTerminal(machineId: string, terminal: Terminal): void {
  view({ kind: "terminal", machineId, cwd: terminal.cwd, termId: terminal.id, start: false });
}

export function showTerminals(machineId: string): void {
  const last = lastShell(machineId);
  if (last) return showView(last);
  const running = content.terminals[machineId]?.at(-1);
  if (running) resumeTerminal(machineId, running);
  else newTerminal(machineId);
}
