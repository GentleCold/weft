import { board, play, validCount } from "../../app/src/lib/boxes";
import { createPaper, isPaper, playPaper, replayPaper } from "../../app/src/lib/paper";
import { GAME_BODY, gameScope, sharedProof } from "../../app/src/lib/sharedEnvelope";
import type { ClientToHub, GameSave, GameTable, HubToClient, PaperTable, SharedMessage, SharingClient }
  from "../../app/src/proto";
import { verifySignature } from "./access";
import { binary, sameClients } from "./inbox";
import { random, type Vault } from "./vault";

type Index = {
  saves: (GameSave & { recipients: string[]; receipts?: Record<string, string>; pass_play?: boolean })[];
  table: GameTable | null;
  paper?: (PaperTable & { expires: number })[];
  expires: number;
};

const index = "games-index";
const key = (save: GameSave) => "games-" + save.sender + "-" + save.slot;

// One bounded table per board game, independent of encrypted checkpoints.
// All actions run in the Hub's serialized control queue.
export class Games {
  constructor(private vault: Vault, private hub: string) {}

  async handle(
    { request_id, action, paper, pass_play }: Extract<ClientToHub, { type: "game" }>,
    signer: string, clients: SharingClient[], changed: () => void,
  ): Promise<HubToClient> {
    const me = clients.find(c => c.signing_key === signer);
    if (!me || !action || typeof action !== "object") return { type: "config_saved", request_id, error: "changed" };
    const state: Index = await this.vault.read<Index>(index) ?? { saves: [], table: null, expires: 0 };
    const writes = new Map<string, unknown>();
    const active = (id: string) => clients.some(c => c.signing_key === id);
    // The last entry in commit order stays authoritative after its author
    // leaves. Only original recipients still paired can read or rewrap it.
    const heads = new Map(state.saves.map(save => [save.slot, save]));
    const paired = new Set(clients.map(client => client.public_key));
    for (const [slot, head] of heads) {
      if (!head.recipients.some(key => paired.has(key))) heads.delete(slot);
    }
    state.saves = state.saves.filter(save => {
      if (heads.has(save.slot) && save.recipients.some(key => paired.has(key))) return true;
      writes.set(key(save), undefined);
      return false;
    });
    const expired = (table: GameTable | PaperTable, expires: number) =>
      Date.now() >= expires || !active(table.host) || !!table.guest && !active(table.guest);
    if (state.paper?.some(t => expired(t, t.expires))) {
      state.paper = state.paper.filter(t => !expired(t, t.expires));
      writes.set(index, state);
    }
    if (state.table && expired(state.table, state.expires)) {
      state.table = null;
      writes.set(index, state);
    }
    const supported = (slot: GameSave["slot"]) =>
      slot === "boxes" || slot === "rush" || (paper === true || pass_play === true) && isPaper(slot);
    // Earlier clients interpret unknown rules as corruption and offer to replace the save.
    const readable = (s: Index["saves"][number]) =>
      (!s.pass_play || pass_play === true) && s.recipients.includes(me.public_key);
    const visible = () => state.saves.filter(s => supported(s.slot) && heads.get(s.slot) === s && readable(s));
    const finish = async (ok: boolean, message: SharedMessage | null = null): Promise<HubToClient> => {
      if (writes.size) {
        writes.set(index, state);
        await this.vault.write(writes);
        changed();
      }
      const saves = visible().map(({ slot, sender, id, previous, at, receipts }) => ({
        slot, sender, id, previous, at, accepted: receipts?.[signer],
      }));
      const waiting = [...heads.values()].filter(s =>
        supported(s.slot) && !readable(s)).map(s => s.slot);
      return {
        type: "game_state", request_id, clients, saves, waiting, table: state.table, message,
        paper: paper === true ? state.paper?.map(({ expires: _, ...t }) => t) : undefined,
        error: ok ? null : "changed",
      };
    };
    if (action.kind === "list") return finish(true);
    if (action.kind === "get") {
      const save = visible().find(s => s.id === action.id && s.sender === action.sender && s.slot === action.slot);
      if (!save) return finish(false);
      let message: SharedMessage | undefined;
      try {
        message = await this.vault.read<SharedMessage>(key(save));
      } catch (error) {
        // Expose the still-authoritative manifest for a damaged body only.
        // Storage outages and index errors must never prompt replacement.
        if (!(error instanceof SyntaxError || error instanceof DOMException && error.name === "OperationError")) {
          throw error;
        }
      }
      return finish(!!message, message);
    }
    if (action.kind === "save") {
      const { slot, previous } = action;
      if (!action.message || !supported(slot)) return finish(false);
      const old = heads.get(slot);
      const { id, sender, ephemeral, keys, body, parts, signature } = action.message;
      const message = { id, sender, ephemeral, keys, body, parts, signature };
      if (old && !readable(old) ||
          previous !== (old?.id ?? null) || typeof id !== "string" || !/^[a-f0-9]{32}$/.test(id) ||
          id === previous || sender !== signer || typeof ephemeral !== "string" || !/^[a-f0-9]{64}$/.test(ephemeral) ||
          parts !== 0 || !sameClients(message, clients) || !binary(body, GAME_BODY + 16) ||
          !await verifySignature(sender, signature, sharedProof(gameScope(this.hub, slot, previous), message))) {
        return finish(false);
      }
      // One acknowledgement per current writer, regardless of the number of later moves.
      const receipts: Record<string, string> = {};
      for (const { signing_key } of clients) {
        const last = old?.receipts?.[signing_key];
        if (last) receipts[signing_key] = last;
      }
      receipts[signer] = id;
      // Mark both modes alike. The encrypted payload alone identifies the opponent.
      const save = { id, slot, previous, sender, at: Date.now(), receipts,
        pass_play: isPaper(slot) && pass_play === true || undefined,
        recipients: keys.map(([recipient]) => recipient) };
      // Reading a pre-upgrade index must not delete independent client saves.
      for (const prior of state.saves) if (prior.slot === slot) writes.set(key(prior), undefined);
      heads.set(slot, save);
      state.saves = [...state.saves.filter(s => s.slot !== slot), save];
      writes.set(key(save), message);
      return finish(true);
    }

    const expires = Date.now() + 86400_000;
    if (action.kind === "open_paper") {
      const { slot, seeds } = action;
      if (paper !== true || !isPaper(slot) || !Number.isInteger(seeds) || state.paper?.some(t => t.slot === slot)) {
        return finish(false);
      }
      try { createPaper(slot, seeds); }
      catch { return finish(false); }
      (state.paper ??= []).push({ slot, seeds, revision: random(), host: signer, guest: null, moves: [], expires });
      writes.set(index, state);
      return finish(true);
    }
    const room = paper === true && "revision" in action && state.paper?.find(t => t.revision === action.revision);
    if (room) {
      if (action.kind === "join") {
        if (room.guest || signer === room.host) return finish(false);
        room.guest = signer;
      } else if (action.kind === "leave") {
        if (signer !== room.host && signer !== room.guest) return finish(false);
        state.paper = state.paper!.filter(t => t !== room);
      } else if (action.kind === "draw" && isPaper(room.slot) && room.guest) {
        const b = replayPaper(room.slot, room.seeds, room.moves);
        if (signer !== (b.turn === 1 ? room.host : room.guest) || !playPaper(b, action.path)) return finish(false);
        room.moves.push(action.path);
      } else return finish(false);
      room.revision = random();
      room.expires = expires;
      writes.set(index, state);
      return finish(true);
    }
    const table = state.table;
    if (action.kind === "create") {
      const { cols, rows, first } = action;
      if (table || !validCount(cols) || !validCount(rows) || ![1, 2].includes(first)) return finish(false);
      state.table = { revision: random(), host: signer, guest: null, cols, rows, first, moves: [] };
    } else {
      if (!table || table.revision !== action.revision) return finish(false);
      if (action.kind === "join") {
        if (table.guest || signer === table.host) return finish(false);
        table.guest = signer;
      } else if (action.kind === "leave") {
        if (signer !== table.host && signer !== table.guest) return finish(false);
        state.table = null;
      } else if (action.kind === "move") {
        const { cols, rows, moves, first } = table;
        const b = moves.reduce(play, board({ size: [cols, rows], first: first === 1 ? 1 : 2, opponent: "local" }));
        if (!table.guest || signer !== (b.turn === 1 ? table.host : table.guest) || play(b, action.edge) === b) {
          return finish(false);
        }
        moves.push(action.edge);
      } else return finish(false);
      table.revision = random();
    }
    state.expires = expires;
    writes.set(index, state);
    return finish(true);
  }
}
