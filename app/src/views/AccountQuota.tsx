import { createSignal, For, Show } from "solid-js";

import { clockTime } from "../lib/format";
import { newer } from "../lib/update";
import type { Cli, ExistingWorktree, Machine, QuotaWindow } from "../proto";
import { targetOfMachine } from "../state/hub";
import { ask } from "../state/sessions";
import { t } from "../strings";
import { IconButton } from "./ui";

const labels = t.quota;

function remaining(row: QuotaWindow) {
  const value = row.remaining_percent;
  if (value === null) return row.remaining_amount?.toLocaleString() ?? "—";
  if (value > 0 && value < 0.1) return "<0.1%";
  if (value > 99.9 && value < 100) return ">99.9%";
  return Math.round(value * 10) / 10 + "%";
}

export function AccountQuota(props: {
  machine: Machine; cli: Cli; project?: string; worktree?: string; checkout?: ExistingWorktree;
}) {
  // Discard the snapshot (including pending replies) on a machine or harness switch.
  const key = () => props.machine.online && newer(props.machine.version, "0.1.31") &&
    [props.machine.id, props.cli, props.project, props.worktree, props.checkout?.stamp].join("/");
  return <Show when={key()} keyed>{(_key) => {
    const [open, setOpen] = createSignal(false);
    const [busy, setBusy] = createSignal(false);
    const [snapshot, setSnapshot] = createSignal<{ rows: QuotaWindow[]; at: number }>();
    const load = async () => {
      setOpen(true);
      if (busy()) return;
      setBusy(true);
      setSnapshot(undefined);
      try {
        const target = targetOfMachine(props.machine.id);
        if (!target) return;
        const result = await ask(target, {
          kind: "account_quota", cli: props.cli, project_id: props.project ?? null,
          worktree_session: props.worktree ?? null, checkout: props.checkout,
        }, "account_quota");
        setSnapshot({ rows: result.windows, at: Date.now() });
      } catch {
        // Raw CLI errors may contain account information.
      } finally {
        setBusy(false);
      }
    };
    return <div class="account-quota">
      <div class="quota-head">
        <button type="button" class="link" aria-expanded={open() ? "true" : "false"}
          aria-label={t.cli[props.cli] + " " + (open() ? labels.hide : labels.check)}
          onClick={() => open() ? setOpen(false) : load()}>
          {open() ? labels.hide : labels.check}
        </button>
        <Show when={open()}>
          <span role="status">{busy() ? labels.checking : snapshot() ? labels.updated(clockTime(snapshot()!.at)) : ""}</span>
          <IconButton icon="refresh" label={t.cli[props.cli] + " " + labels.refresh} disabled={busy()} onClick={load} />
        </Show>
      </div>
      <Show when={open() && !busy()}>
        <Show when={snapshot()?.rows.length} fallback={
          <p role="status">{snapshot() ? labels.empty : labels.failed}</p>
        }>
          <For each={snapshot()?.rows}>{(row) => {
            const name = [row.label, row.minutes && labels.period(row.minutes)].filter(Boolean).join(" · ");
            return <div class="quota-window">
              <span>{name || t.cli[props.cli]}</span>
              <strong>{labels.left(remaining(row))}</strong>
              <Show when={row.resets_at}>{(at) => <span>{labels.reset(clockTime(at()))}</span>}</Show>
            </div>;
          }}</For>
        </Show>
      </Show>
    </div>;
  }}</Show>;
}
