import { createSignal, For, onCleanup, Show } from "solid-js";

import type { Board, Rules } from "../lib/boxes";
import type { GameSlot } from "../proto";
import type { createGameSync } from "../state/games";
import { asking, confirm } from "../state/ui";
import { t } from "../strings";
import { Setup } from "./Boxes";
import { IconButton } from "./ui";

const label = t.gameSync;
const date = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
export type GamePage = "lobby" | "create" | "table";

export function GameLobby(props: {
  sync: ReturnType<typeof createGameSync>; initial: Board; creating: boolean; blocked: (slot: GameSlot) => boolean;
  localError: boolean; pending: boolean; revision: (slot: GameSlot) => string | null;
  show: (page: GamePage) => void; focus: () => void; restored: () => void; reload: () => void;
}) {
  const sync = props.sync;
  const saving = () => sync.saving() || props.pending;
  const status = () => props.localError ? label.unsaved :
    saving() ? label.saving : sync.unsaved() ? label.unsaved : label.synced;
  const [stale, setStale] = createSignal(false);
  let active = true;
  onCleanup(() => { active = false; });
  const enter = () => { if (active) props.show("table"); };
  function create({ size, first }: Rules) {
    const [cols, rows] = Array.isArray(size) ? size : [size, size];
    props.focus();
    void sync.act({ kind: "create", cols, rows, first }, enter);
  }
  function join() {
    const table = sync.table();
    if (!table) return;
    props.focus();
    if (sync.seat()) void sync.act({ kind: "list" }, next => { if (sync.seat(next.table)) enter(); });
    else void sync.act({ kind: "join", revision: table.revision }, enter);
  }
  return <Show when={!props.creating} fallback={
    <Setup initial={props.initial} live disabled={sync.busy() || !sync.online()} start={create} />
  }>
    <div class="game-lobby">
      <section>
        <h3>{t.boxes.title} · {label.live}</h3>
        <Show when={sync.table()} fallback={
          <>
            <p>{label.detail}</p>
            <button class="loom-main" type="button" disabled={!sync.online() || sync.busy()}
              onClick={() => props.show("create")}>{label.create}</button>
          </>
        }>{table =>
          <>
            <p>{sync.name(table().host)} · {table().cols} × {table().rows} · {table().guest ?
              label.sitting : label.waiting}</p>
            <button class="loom-main" type="button"
              disabled={!sync.online() || sync.busy() || !sync.seat() && !!table().guest} onClick={join}>
              {sync.seat() ? label.enter : table().guest ? label.sitting : label.join}
            </button>
          </>
        }</Show>
      </section>
      <section>
        <h3>{label.progress}
          <Show when={sync.online()}><small role="status">{status()}</small></Show>
          <IconButton label={label.refresh} icon="refresh" disabled={!sync.online() || sync.busy() || sync.saving()}
            onClick={() => { props.focus(); sync.refresh(); }} />
        </h3>
        <Show when={stale() || sync.recovery()} fallback={<p>{sync.online() ? label.info : label.offline}</p>}>
          <p role="alert">{label.stale}
            <button type="button" class="link" disabled={props.pending} onClick={props.reload}>{label.reload}</button>
          </p>
        </Show>
        <Show when={sync.online() && !sync.saving() && !sync.saves().length}><p>{label.empty}</p></Show>
        <For each={sync.saves()} keyed={s => s.sender + s.slot}>{save => {
          const game = () => save().slot === "boxes" ? t.boxes.title : t.loom.title;
          return <div class="game-save">
            <div><strong>{game()} · <bdi>{sync.name(save().sender) ?? label.device}</bdi></strong>
              <small>{date.format(save().at)}</small>
            </div>
            <button type="button" disabled={props.blocked(save().slot) || !sync.online() || sync.busy()}
              onClick={() => {
                const row = save(), title = game();
                props.focus();
                void sync.restore(row, raw => {
                  if (!active || props.creating || props.blocked(row.slot)) return false;
                  if (props.revision(row.slot) === raw) return true;
                  setStale(true);
                  return false;
                }, async () => !asking() && confirm(label.restore(title), label.resume), props.restored);
              }}>
              {label.resume}
            </button>
          </div>;
        }}</For>
      </section>
    </div>
  </Show>;
}
