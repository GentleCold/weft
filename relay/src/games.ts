import { board, play, validCount } from "../../app/src/lib/boxes";
import { GAME_BODY, gameScope, sharedProof } from "../../app/src/lib/sharedEnvelope";
import type { ClientToHub, GameSave, GameTable, HubToClient, SharedMessage, SharingClient } from "../../app/src/proto";
import { verifySignature } from "./access";
import { binary, sameClients } from "./inbox";
import { random, type Vault } from "./vault";

type Index = {
  saves: (GameSave & { recipients: string[]; receipts?: Record<string, string> })[];
  table: GameTable | null;
  expires: number;
};

const index = "games-index";
const key = (save: GameSave) => "games-" + save.sender + "-" + save.slot;

// One bounded table, independent of the two shared encrypted checkpoints.
// All actions run in the Hub's serialized control queue.
export class Games {
  constructor(private vault: Vault, private hub: string) {}

  async handle(
    { request_id, action }: Extract<ClientToHub, { type: "game" }>, signer: string, clients: SharingClient[],
    changed: () => void,
  ): Promise<HubToClient> {
    const me = clients.find(c => c.signing_key === signer);
    if (!me || !action) return { type: "config_saved", request_id, error: "changed" };
    const state = await this.vault.read<Index>(index) ?? { saves: [], table: null, expires: 0 };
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
    if (state.table && (Date.now() >= state.expires || !active(state.table.host) ||
        state.table.guest && !active(state.table.guest))) {
      state.table = null;
      writes.set(index, state);
    }
    const visible = () => state.saves.filter(s => heads.get(s.slot) === s && s.recipients.includes(me.public_key));
    const finish = async (ok: boolean, message: SharedMessage | null = null): Promise<HubToClient> => {
      if (writes.size) {
        writes.set(index, state);
        await this.vault.write(writes);
        changed();
      }
      const saves = visible().map(({ slot, sender, id, previous, at, receipts }) => ({
        slot, sender, id, previous, at, accepted: receipts?.[signer],
      }));
      const waiting = [...heads.values()].filter(s => !s.recipients.includes(me.public_key)).map(s => s.slot);
      return {
        type: "game_state", request_id, clients, saves, waiting, table: state.table, message,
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
      if ((slot !== "boxes" && slot !== "rush") || !action.message) return finish(false);
      const old = heads.get(slot);
      const { id, sender, ephemeral, keys, body, parts, signature } = action.message;
      const message = { id, sender, ephemeral, keys, body, parts, signature };
      if (old && !old.recipients.includes(me.public_key) ||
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
      const save = { id, slot, previous, sender, at: Date.now(), receipts,
        recipients: keys.map(([recipient]) => recipient) };
      // Reading a pre-upgrade index must not delete independent client saves.
      for (const prior of state.saves) if (prior.slot === slot) writes.set(key(prior), undefined);
      heads.set(slot, save);
      state.saves = [...state.saves.filter(s => s.slot !== slot), save];
      writes.set(key(save), message);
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
    state.expires = Date.now() + 86400_000;
    writes.set(index, state);
    return finish(true);
  }
}
