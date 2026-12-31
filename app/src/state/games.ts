import { createEffect, createMemo, createSignal, onCleanup, untrack } from "solid-js";

import { readSelection, resumeBoard } from "../lib/boxes";
import { hex, utf8 } from "../lib/bytes";
import { readShelf, validateReplays } from "../lib/loom";
import { GAME_BODY, gameScope } from "../lib/sharedEnvelope";
import { openShared, prepareShared, sharingIdentity } from "../lib/sharing";
import type { GameAction, GameSave, GameSlot } from "../proto";
import { approvals, gameRequest, gameRevision, hub, sharingHub, watchGames } from "./hub";
import { interruptedRush, localShelf, retireJournal, rushJournal } from "./loom";
import { currentProfile, leavePending, profileKey } from "./pairing";

class RevisionChanged extends Error {}

type State = Awaited<ReturnType<typeof gameRequest>>;
const storageKey = (slot: GameSlot) => profileKey(slot === "boxes" ? "weft.boxes" : "weft.tide");
const layout = () => profileKey("weft.loom.layout");
const usable = () => currentProfile() && !leavePending();
const scope = () => hub.features.includes("games") && hub.status === "online" && sharingHub();
const validLayout = (v: unknown) => v === null || v === "dock" || v === "float";

function effectiveLayout(dock: string | null) {
  if (dock !== null) return dock;
  try { return localShelf(localStorage.getItem(storageKey("rush"))).dock ? "dock" : "float"; }
  catch { return "dock"; }
}

async function validated(slot: GameSlot, text: string, active: () => boolean) {
  const data = JSON.parse(text);
  const { raw, dock } = data;
  if (Object.keys(data).length !== 2 || typeof raw !== "string" || !validLayout(dock) || dock === null) {
    throw new Error("Invalid save");
  }
  if (slot === "boxes") resumeBoard(raw);
  else await validateReplays(readShelf(raw), active);
  return { raw, dock };
}

export function createGameSync() {
  const [state, setState] = createSignal<State>();
  const [busy, setBusy] = createSignal(false);
  const [actionFailed, setFailed] = createSignal(false);
  const [listFailed, setListFailed] = createSignal(false);
  const failed = () => actionFailed() || listFailed();
  const [saving, setSaving] = createSignal(false);
  const [unsaved, setUnsaved] = createSignal(false);
  const [recovery, setRecovery] = createSignal(false);
  const me = createMemo(() => hub.pairing && sharingIdentity(hub.pairing.privateKey).signing_key);
  const table = createMemo(() => state()?.table, {
    equals: (a, b) => a?.revision === b?.revision,
  });
  const seat = (at = table()) => !at ? 0 : at.host === me() ? 1 : at.guest === me() ? 2 : 0;
  const name = (key: string) => state()?.clients.find(c => c.signing_key === key)?.name;
  const saves = createMemo(() => (state()?.saves ?? []).filter(s => s.sender !== me()).sort((a, b) => b.at - a.at));
  let disposed = false, pending = false, locked = false, serial = 0, applied = 0;
  onCleanup(() => { disposed = true; });

  function snapshot(slot: GameSlot) {
    const raw = localStorage.getItem(storageKey(slot)), dock = localStorage.getItem(layout());
    const journal = slot === "rush" ? rushJournal() : null;
    if (slot === "boxes") resumeBoard(raw);
    else {
      const interrupted = interruptedRush(raw, journal) !== undefined;
      setRecovery(interrupted);
      if (interrupted) throw new Error("Pending recovery");
    }
    if (!validLayout(dock)) throw new Error("Invalid layout");
    return { raw, dock, journal };
  }

  async function request(action: GameAction) {
    const id = ++serial, hubId = scope();
    if (!hubId || !usable()) throw new Error("Offline");
    const next = await gameRequest(action);
    if (hubId !== scope() || !usable()) throw new Error("Connection changed");
    if (id > applied) {
      applied = id;
      setState({ ...next, message: null });
      setListFailed(false);
    }
    if (next.error) throw new RevisionChanged("Game changed");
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
  async function checkLocal(raw: string) {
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
    await validateReplays({
      round: resumed ? undefined : next,
      best: changed("record", best), daily: changed("record", daily),
    });
    verified = keep;
  }

  async function upload(slot: GameSlot, latest: State) {
    const hubId = scope(), secret = hub.pairing?.privateKey;
    if (!hubId || !secret || !usable()) throw new Error("Offline");
    const { raw, dock } = snapshot(slot);
    if (raw === null) return;
    const text = JSON.stringify({ raw, dock: effectiveLayout(dock) });
    const { clients } = latest;
    const previous = latest.saves.find(s => s.slot === slot && s.sender === me())?.id ?? null;
    const receipt = profileKey("weft.synced." + slot);
    const input = JSON.stringify([text, clients.map(c => c.public_key)]);
    const hash = hex(new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode(input))));
    if (previous && localStorage.getItem(receipt) === previous + hash) return;
    if (slot === "rush") await checkLocal(raw);
    const binding = gameScope(hubId, slot, previous);
    const { message } = await prepareShared(binding, secret, clients, text, undefined, GAME_BODY);
    if (hubId !== scope()) throw new Error("Offline");
    const current = snapshot(slot);
    if (raw !== current.raw || dock !== current.dock) {
      pending = true;
      return;
    }
    await request({ kind: "save", slot, previous, message });
    localStorage.setItem(receipt, message.id + hash);
  }

  // Drain saves after the panel closes as well. Offline progress stays in the
  // profile and is compared again on open, reconnect and membership changes.
  let flushing = false;
  async function flush() {
    if (flushing || !scope()) return;
    let retries = 0;
    flushing = true;
    setSaving(true);
    try {
      while (pending && scope()) {
        pending = false;
        const latest = await request({ kind: "list" });
        const results = await Promise.allSettled([upload("boxes", latest), upload("rush", latest)]);
        if (results.some(r => r.status === "rejected" && r.reason instanceof RevisionChanged) && retries++ < 2) {
          pending = true;
        }
        setUnsaved(results.some(r => r.status === "rejected"));
      }
    } catch {
      setUnsaved(true);
      setListFailed(true);
      // A checkpoint may have arrived and its debounce expired during the failed request.
      if (pending && scope()) schedule();
    }
    finally { flushing = false; setSaving(false); }
  }
  let timer = 0;
  function schedule(localRound?: string) {
    if (localRound) played = localRound;
    pending = true;
    setSaving(true);
    clearTimeout(timer);
    timer = window.setTimeout(() => void flush(), 180);
  }
  function refresh() {
    setFailed(false);
    pending = true;
    void flush();
  }
  // A final save can outlive the panel. Its list request must not resubscribe the socket.
  createEffect(scope, online => {
    if (!online) return;
    watchGames(true);
    return () => watchGames(false);
  });
  createEffect(() => scope() && [sharingHub(), approvals()?.revision] as const, source => {
    if (source) untrack(refresh);
  });
  createEffect(gameRevision, (revision, previous) => {
    if (revision === previous || previous === undefined || !untrack(scope)) return;
    void untrack(() => request({ kind: "list" })).catch(() => setListFailed(true));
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
  function restore(
    save: GameSave, current: (raw: string | null) => boolean, proceed: () => Promise<boolean>, restored: () => void,
  ) {
    const { slot, sender, id, previous } = save;
    const hubId = scope(), secret = hub.pairing?.privateKey;
    if (!hubId || !secret) return;
    let before: ReturnType<typeof snapshot>;
    try { before = snapshot(slot); }
    catch { return void setFailed(true); }
    if (!current(before.raw)) return;
    return act({ kind: "get", slot, sender, id }, async ({ message }) => {
      if (!message || message.sender !== sender || message.id !== id || message.parts) throw new Error("Invalid save");
      const opened = await openShared(gameScope(hubId, slot, previous), secret, message);
      const active = () => !disposed && current(before.raw);
      if (!active() || opened.file) return;
      const data = await validated(slot, opened.text, active);
      if (disposed || !current(snapshot(slot).raw)) return;
      if (!await proceed() || disposed || !current(before.raw)) return;
      // A confirmation can outlive a notification or reconnect. Re-read the
      // manifest before taking the local lock and reject superseded choices.
      const available = (reply?: State) =>
        reply?.saves.some(s => s.id === id && s.sender === sender && s.slot === slot);
      const key = storageKey(slot);
      const commit = (observed: number) => {
        if (gameRevision() !== observed) return false;
        const now = snapshot(slot);
        if (disposed || !current(now.raw) || !usable() || scope() !== hubId ||
            !available(state()) || now.raw !== before.raw || now.dock !== before.dock) {
          throw new Error("Game changed");
        }
        const selection = profileKey("weft.game"), selected = localStorage.getItem(selection);
        readSelection(selected);
        const undo: (() => void)[] = [];
        const write = (name: string, value: string, old: string | null) => {
          if (value === old) return;
          localStorage.setItem(name, value);
          undo.push(() => old === null ? localStorage.removeItem(name) : localStorage.setItem(name, old));
        };
        try {
          write(key, data.raw, now.raw);
          write(layout(), data.dock, now.dock);
          write(selection, slot, selected);
          // An old journal must not be revived by restoring its original base.
          retireJournal(now.journal);
        } catch (error) {
          // Free newly allocated preferences before restoring a larger save under quota pressure.
          for (const revert of undo.reverse()) revert();
          throw error;
        }
        schedule();
        restored();
        return true;
      };
      // A notification can concern another game. Recheck outside the lock before giving up.
      for (let attempt = 0; attempt < 3 && !disposed; attempt++) {
        if (!available(await request({ kind: "list" }))) throw new RevisionChanged();
        const observed = gameRevision();
        if (navigator.locks ? await navigator.locks.request(key, () => commit(observed)) : commit(observed)) return;
      }
      throw new RevisionChanged();
    });
  }
  return {
    table, seat, name, saves, online: scope, busy, failed, saving, unsaved, recovery, refresh, save: schedule,
    trackResume, act, restore,
  };
}
