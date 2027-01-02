import { createEffect, createMemo, createSignal, onCleanup, untrack } from "solid-js";

import { compareReplies, resumeBoard, serializeBoard } from "../lib/boxes";
import { hex, utf8 } from "../lib/bytes";
import { acknowledged, compareProgress, pendingReceipt, progressPlan } from "../lib/gameProgress";
import { readShelf, shelfContent, validateReplays, type Rush } from "../lib/loom";
import { isPaper, resumePaper, serializePaper, type Paper, type PaperSlot } from "../lib/paper";
import { GAME_BODY, gameScope } from "../lib/sharedEnvelope";
import { openShared, prepareShared, sharingIdentity } from "../lib/sharing";
import type { GameAction, GameSlot, SharedMessage } from "../proto";
import { approvals, gameRequest, gameRevision, hub, sharingHub, watchGames } from "./hub";
import { interruptedRush, journalKey, retireJournal, rushJournal } from "./loom";
import { currentProfile, leavePending, profileKey } from "./pairing";

class RevisionChanged extends Error {}

type State = Awaited<ReturnType<typeof gameRequest>>;
const storageKey = (slot: GameSlot) => profileKey(slot === "rush" ? "weft.tide" : "weft." + slot);
const receiptKey = (slot: GameSlot) => profileKey("weft.synced." + slot);
const usable = () => currentProfile() && !leavePending();
const scope = () => hub.features.includes("game_progress") && hub.status === "online" && sharingHub();
const digest = async (text: string) => hex(new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode(text))));
const content = (slot: GameSlot, raw: string) => digest(slot === "rush" ? shelfContent(raw) : raw);
const audience = (keys: string[]) => digest(keys.sort().join(","));
const slots = ["boxes", "rush", "soccer", "sprouts"] as const;
const supported = (slot: GameSlot) => !isPaper(slot) || hub.features.includes("paper_games");
type Conflict = { id: string; local: string | null; invalid?: boolean };
type Choice = Conflict & { keep: boolean };
type View = {
  ready: (slot: GameSlot) => boolean;
  revision: (slot: GameSlot) => string | null;
  apply: (slot: GameSlot, raw: string, resumed?: Rush) => void;
};

// Verification can cover an entire computer rebound chain. Fall back to
// asking the player if the worker is unavailable or cannot finish in time.
function compareBoards(local: Paper, remote: Paper) {
  return new Promise<"read" | "write" | "conflict">(resolve => {
    let worker: Worker | undefined;
    const timer = window.setTimeout(() => finish("conflict"), 5000);
    function finish(result: "read" | "write" | "conflict") {
      clearTimeout(timer);
      worker?.terminate();
      resolve(result);
    }
    try {
      worker = new Worker(new URL("../lib/paperWorker.ts", import.meta.url), { type: "module" });
      worker.onmessage = e => finish(e.data);
      worker.onerror = () => finish("conflict");
      worker.postMessage({ local, remote });
    } catch { finish("conflict"); }
  });
}

export function createGameSync() {
  const [state, setState] = createSignal<State>();
  const [busy, setBusy] = createSignal(false);
  const [catchingUp, setCatchingUp] = createSignal<readonly GameSlot[]>(slots);
  const [actionFailed, setFailed] = createSignal(false);
  const [recovery, setRecovery] = createSignal(false);
  const [conflicts, setConflicts] = createSignal<Partial<Record<GameSlot, Conflict>>>({});
  const online = (slot: GameSlot = "boxes") => supported(slot) && scope();
  const upgrade = (slot: GameSlot) => hub.status === "online" && !online(slot);
  const waiting = (slot: GameSlot) => state()?.waiting?.includes(slot);
  const [choices, setChoices] = createSignal<Partial<Record<GameSlot, Choice>>>({});
  const resolving = (slot: GameSlot) => !!choices()[slot];
  const checked = new Map<GameSlot, string>();
  // Every live move refreshes all slots. Only replay a changed solo history.
  const histories = new Map<PaperSlot, { source: string; raw: string; board: Paper }>();
  function localPaper(slot: PaperSlot, source: string) {
    const known = histories.get(slot);
    if (known?.source === source) return known;
    const board = resumePaper(slot, source);
    const parsed = { source, raw: serializePaper(board), board };
    histories.set(slot, parsed);
    return parsed;
  }
  let view: View;
  const me = createMemo(() => hub.pairing && sharingIdentity(hub.pairing.privateKey).signing_key);
  const table = createMemo(() => state()?.table, {
    equals: (a, b) => a?.revision === b?.revision,
  });
  const paperTable = (slot: PaperSlot) => state()?.paper?.find(t => t.slot === slot);
  const seat = (at: Pick<NonNullable<State["table"]>, "host" | "guest"> | null | undefined = table()) =>
    !at ? 0 : at.host === me() ? 1 : at.guest === me() ? 2 : 0;
  let disposed = false, locked = false, serial = 0, applied = 0;
  const storage = ({ key, oldValue, newValue }: StorageEvent) => {
    if (key === journalKey()) jobs.rush.schedule();
    for (const slot of slots) {
      if (key === storageKey(slot) || key === receiptKey(slot) && acknowledged(oldValue, newValue)) {
        jobs[slot].schedule();
      }
    }
  };
  window.addEventListener("storage", storage);
  onCleanup(() => {
    disposed = true;
    window.removeEventListener("storage", storage);
  });

  async function request(action: GameAction) {
    const id = ++serial, hubId = scope();
    if (!hubId || !usable()) throw new Error("Offline");
    const next = await gameRequest(action);
    if (hubId !== scope() || !usable()) throw new Error("Connection changed");
    if (id > applied) {
      applied = id;
      setState({ ...next, message: null });
    }
    // A failed get returns the current manifest. If this exact version is
    // still visible its body is missing, so let the recipient repair it.
    if (next.error && !(action.kind === "get" && next.saves.some(s =>
      s.slot === action.slot && s.id === action.id && s.sender === action.sender))) throw new RevisionChanged();
    return next;
  }

  // Reuse the local game's time-sliced reconstruction only for the exact same saved round.
  let played: string | undefined;
  let loading: { raw: string; ready: Promise<boolean> } | undefined;
  function trackResume(raw: string) {
    let finish!: (valid: boolean) => void;
    const ready = new Promise<boolean>(resolve => { finish = resolve; });
    loading = { raw, ready };
    return (valid: boolean) => {
      if (loading?.ready === ready) {
        if (valid) played = raw;
        loading = undefined;
      }
      finish(valid);
    };
  }
  let verified = new Set<string>();
  async function checkShelf(raw: string, active?: () => boolean) {
    const { round, daily, best } = readShelf(raw);
    const keep = new Set<string>();
    const changed = <T,>(slot: string, tape: T | undefined) => {
      if (!tape) return;
      const key = slot + JSON.stringify(tape);
      keep.add(key);
      if (!verified.has(key)) return tape;
    };
    const next = changed("active", round);
    const resumed = played === raw || loading?.raw === raw && await loading.ready;
    const restored = await validateReplays({
      round: resumed ? undefined : next,
      best: changed("record", best), daily: changed("record", daily),
    }, active);
    verified = keep;
    return restored;
  }

  async function decode(
    slot: GameSlot, scope: string, secret: string, message: SharedMessage, active: () => boolean,
  ) {
    const opened = await openShared(scope, secret, message);
    const payload: { raw: unknown; dock: unknown } = JSON.parse(opened.text);
    const { raw, dock } = payload;
    if (opened.file || Object.keys(payload).length !== 2 || typeof raw !== "string" ||
        dock !== "dock" && dock !== "float") throw new Error("Invalid save");
    if (!active()) throw new DOMException("Cancelled", "AbortError");
    if (slot === "boxes") return { raw: serializeBoard(resumeBoard(raw)) };
    if (isPaper(slot)) return { raw: serializePaper(resumePaper(slot, raw)) };
    return { raw, resumed: await checkShelf(raw, active) };
  }

  async function reconcile(slot: GameSlot, latest: State, recipients: string, choice?: Choice) {
    const hubId = scope(), secret = hub.pairing?.privateKey;
    if (!hubId || !secret || !usable()) throw new Error("Offline");
    const key = storageKey(slot), receipt = receiptKey(slot);
    const before = localStorage.getItem(key), mark = localStorage.getItem(receipt);
    const restoreMark = () => {
      if (mark === null) localStorage.removeItem(receipt);
      else localStorage.setItem(receipt, mark);
    };
    const journal = slot === "rush" ? rushJournal() : null;
    if (slot === "rush") {
      const interrupted = interruptedRush(before, journal) !== undefined;
      setRecovery(interrupted);
      if (interrupted) return;
    }
    const head = latest.saves.find(s => s.slot === slot);
    const board = slot === "boxes" && before !== null ? resumeBoard(before) : undefined;
    const paper = before !== null && isPaper(slot) ? localPaper(slot, before) : undefined;
    const rawLocal = board ? serializeBoard(board) : paper?.raw ?? before;
    const local = rawLocal === null ? null : await content(slot, rawLocal);
    const plan = progressPlan(local, head?.id, mark, recipients, head?.previous, head?.accepted);
    const conflict = (value?: Conflict) => setConflicts(old => ({ ...old, [slot]: value }));
    const sameSave = () => usable() && scope() === hubId && localStorage.getItem(key) === before &&
      (slot !== "rush" || rushJournal() === journal);
    const current = () => sameSave() && localStorage.getItem(receipt) === mark;
    const withLock = (work: () => void) => navigator.locks ? navigator.locks.request(key, work) : work();
    const visible = () => !disposed && view.ready(slot);
    const active = () => visible() && current();
    // Another window may finish its upload while this one is replaying its
    // local save. Only the save itself needs to stay current for display.
    const refreshView = () => visible() && sameSave() && view.revision(slot) !== before;
    if (before && refreshView()) {
      const resumed = slot === "rush" ? await checkShelf(before, refreshView) : undefined;
      await withLock(() => { if (refreshView()) view.apply(slot, before, resumed); });
    }
    if (!current()) return;
    if (latest.waiting?.includes(slot)) return conflict();
    // Verify an acknowledged body once per connection. Its index entry can
    // survive storage damage, even on a device with a matching local copy.
    if (plan === "idle" && (!head || checked.get(slot) === head.id)) return conflict();

    // Repair applies only to the unreadable revision and the exact local copy the user chose.
    const repair = choice?.invalid && choice.keep && choice.id === head?.id && choice.local === local;
    const known = conflicts()[slot];
    if (known?.invalid && known.id === head?.id && !choice) {
      if (known.local !== local) conflict({ ...known, local });
      return;
    }
    let base: string | undefined;
    if (head && !repair && (plan !== "write" || checked.get(slot) !== head.id)) {
      // An upload can finish checking its base after the panel closes.
      // Only a live, ready view may install an incoming checkpoint.
      const canCheck = plan === "write" || plan === "compare" ? current : active;
      if (!canCheck()) return;
      const { id, sender, previous } = head;
      // Live moves notify both games. Do not fetch and replay the same
      // unresolved run for every edge played at the table.
      if (!choice && known?.id === id && known.local === local) return;
      const { message } = await request({ kind: "get", slot, sender, id });
      let raw: string, resumed: Rush | undefined;
      try {
        if (!message || message.sender !== sender || message.id !== id || message.parts) throw new Error("Invalid save");
        ({ raw, resumed } = await decode(slot, gameScope(hubId, slot, previous), secret, message, canCheck));
      } catch (error) {
        if (!canCheck() || error instanceof DOMException && error.name === "AbortError") return;
        return conflict({ id, local, invalid: true });
      }
      const remote = await content(slot, raw), addressed = await audience(message.keys.map(([key]) => key));
      if (!canCheck()) return;
      let decision = plan === "write" ? "write" : plan !== "read" && local
        ? compareProgress(local, remote, mark, previous, head.accepted) : "read";
      // A retrying computer-turn comparison must not reverse a player's choice.
      if (decision === "conflict" && choice?.id === id && choice.local === local && !choice.invalid) {
        decision = choice.keep ? "write" : "read";
      }
      if (decision === "conflict" && board) decision = compareReplies(board, resumeBoard(raw));
      if (decision === "conflict" && paper) {
        decision = await compareBoards(paper.board, resumePaper(paper.board.slot, raw));
        if (!canCheck()) return;
      }
      if (decision === "conflict") return conflict({ id, local });
      if (decision === "read") {
        if (!active()) return;
        // A replay can take many frames. Recheck the head before replacing local data.
        const fresh = await request({ kind: "list" });
        if (!fresh.saves.some(s => s.slot === slot && s.id === id)) throw new RevisionChanged();
        const observed = gameRevision();
        await withLock(() => {
          if (!active()) return;
          if (observed !== gameRevision() || view.revision(slot) !== before) throw new RevisionChanged();
          if (remote !== local) {
            // Reserve space before writing the body. A crash leaves a recoverable
            // marker, never a new receipt pointing at the old checkpoint.
            localStorage.setItem(receipt, ["install", remote, id, addressed].join(":"));
            try {
              localStorage.setItem(key, raw);
            } catch (error) {
              restoreMark();
              throw error;
            }
          }
          localStorage.setItem(receipt, [id, remote, addressed].join("."));
          checked.set(slot, id);
          if (slot === "rush") retireJournal(journal);
          if (remote !== local) view.apply(slot, raw, resumed);
          if (addressed !== recipients) jobs[slot].schedule();
          conflict();
        });
        return;
      }
      base = remote;
    }
    if (!before || !local || !current()) return;
    if (slot === "rush") await checkShelf(before);
    const previous = head?.id ?? null;
    const text = JSON.stringify({ raw: rawLocal, dock: "dock" });
    const { message } = await prepareShared(gameScope(hubId, slot, previous), secret, latest.clients,
      text, undefined, GAME_BODY);
    // Persist the proposed revision before sending. If we lose the reply,
    // the next list can distinguish an accepted write from an offline undo.
    const sending = pendingReceipt(previous, local, recipients, message.id, mark, base);
    await withLock(() => { if (current()) localStorage.setItem(receipt, sending); });
    if (!usable() || scope() !== hubId || localStorage.getItem(receipt) !== sending) return;
    try {
      await request({ kind: "save", slot, previous, message });
    } catch (error) {
      // A rejection leaves the old base intact. A disconnect is ambiguous,
      // so keep the proposed revision until a subsequent list resolves it.
      if (error instanceof RevisionChanged) await withLock(() => {
        if (usable() && localStorage.getItem(receipt) === sending) restoreMark();
      });
      throw error;
    }
    await withLock(() => {
      if (usable() && scope() === hubId && localStorage.getItem(receipt) === sending) {
        localStorage.setItem(receipt, [message.id, local, recipients].join("."));
        checked.set(slot, message.id);
        conflict();
      }
    });
  }

  // A long replay must not delay board uploads. Each game drains its own
  // edits after close, sharing only the initial list for a Hub notification.
  function queue(slot: GameSlot) {
    const [failed, fail] = createSignal(false);
    let running = false, pending = false, timer = 0;
    async function flush(initial?: Promise<State>) {
      clearTimeout(timer);
      pending = true;
      if (running || !online(slot)) return;
      running = true;
      let retries = 0;
      try {
        while (pending && online(slot)) {
          pending = false;
          let choice: Choice | undefined;
          let retry = false;
          try {
            const latest = await (initial ?? request({ kind: "list" }));
            const recipients = await audience(latest.clients.map(c => c.public_key));
            choice = choices()[slot];
            await reconcile(slot, latest, recipients, choice);
            fail(false);
          } catch (error) {
            if (error instanceof RevisionChanged && retries++ < 2) retry = pending = true;
            else if (!(error instanceof DOMException && error.name === "AbortError")) fail(true);
          } finally {
            initial = undefined;
            setCatchingUp(old => old.includes(slot) ? old.filter(s => s !== slot) : old);
            // Recheck the selected revision and digest on each retry.
            if (!retry && (choice || !pending)) setChoices(old => old[slot] ? { ...old, [slot]: undefined } : old);
          }
        }
      } finally { running = false; }
    }
    function schedule() {
      pending = true;
      if (running) return;
      clearTimeout(timer);
      timer = window.setTimeout(() => void flush(), 150);
    }
    return { schedule, flush, failed };
  }
  const jobs = { boxes: queue("boxes"), rush: queue("rush"), soccer: queue("soccer"), sprouts: queue("sprouts") };
  function saveRush(raw?: string) {
    if (raw) played = raw;
    jobs.rush.schedule();
  }
  function refresh() {
    if (!scope()) return;
    setFailed(false);
    // Keep the table responsive even while checkpoint queues are busy.
    const latest = request({ kind: "list" });
    // Each queue reports its own sync errors. Busy queues fetch
    // a fresh list later, leaving this promise without a consumer.
    void latest.catch(() => {});
    for (const slot of slots) void jobs[slot].flush(latest);
  }
  createEffect(scope, online => {
    if (!online) return;
    checked.clear();
    setCatchingUp(slots);
    watchGames(true);
    // Give a resumed board a short head start. An unresponsive Hub must not suspend play.
    const deadline = window.setTimeout(() => setCatchingUp([]), 750);
    return () => { clearTimeout(deadline); watchGames(false); };
  });
  createEffect(gameRevision, (now, before) => {
    if (before === undefined || now === before || !untrack(scope)) return;
    untrack(refresh);
  });
  createEffect(() => scope() && [sharingHub(), approvals()?.revision] as const, source => {
    if (source) untrack(refresh);
  });

  async function act(action: GameAction, accept?: (next: State) => void | Promise<void>) {
    if (locked) return;
    locked = true;
    setBusy(true);
    setFailed(false);
    try {
      const reply = await request(action);
      if (!disposed) await accept?.(reply);
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "AbortError")) setFailed(true);
    }
    finally { locked = false; setBusy(false); }
  }

  function connect(current: View) {
    const replacing = !!view;
    view = current;
    if (replacing) untrack(refresh);
    for (const slot of slots) createEffect(() => current.ready(slot), (ready, before) => {
      if (ready && before === false) jobs[slot].schedule();
    });
  }
  function resolve(slot: GameSlot, keep: boolean) {
    const conflict = conflicts()[slot];
    if (!conflict || resolving(slot) || !scope()) return;
    setChoices(old => ({ ...old, [slot]: { ...conflict, keep } }));
    void jobs[slot].flush();
  }
  const saveFailed = (slot: GameSlot) => jobs[slot].failed();
  const waitForBoard = (slot: GameSlot = "boxes") => {
    const conflict = conflicts()[slot];
    return !!online(slot) && (catchingUp().includes(slot) || !!conflict && !conflict.invalid);
  };
  return { table, paperTable, seat, online, waitForBoard, busy, waiting, actionFailed, saveFailed, conflicts,
    recovery, upgrade, resolve, resolving, refresh, connect, saveRush, trackResume, act,
    saveBoard: (slot: GameSlot) => jobs[slot].schedule };
}
