// A request stays visible across panes and settings. Never act on a
// replacement request while a decision for the previous one is in flight.
import { createEffect, createSignal, onCleanup, Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import { checkDigits, control } from "../lib/cloud";
import { approvals, hub } from "../state/hub";
import { t } from "../strings";
import { Button, Weave } from "./ui";

export function DeviceApproval(): JSX.Element {
  const [now, setNow] = createSignal(0);
  const [isolate, setIsolate] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [problem, setProblem] = createSignal("");
  const pending = () => approvals()?.pending.find((one) => one.expires * 1000 > now());
  let timer: number | undefined;
  onCleanup(() => window.clearTimeout(timer));
  createEffect(pending, (item) => {
    window.clearTimeout(timer);
    setProblem("");
    if (!item) return;
    timer = window.setTimeout(() => setNow(Date.now()), Math.max(0, item.expires * 1000 - Date.now()));
  });
  const decide = async (challenge: string, allow: boolean) => {
    const pairing = hub.pairing;
    const item = pending();
    if (busy() || !pairing?.privateKey || !item || item.challenge !== challenge || item.expires * 1000 <= Date.now()) return;
    setBusy(true);
    setProblem("");
    try {
      const result = await control(pairing.relay, pairing.privateKey, {
        type: "decide", token: pairing.token, challenge, allow,
        isolated: allow && item.role === "machine" && (!!item.isolated || isolate() === challenge),
      });
      if (result.type !== "devices") throw new Error();
    } catch {
      if (pending()?.challenge === challenge) setProblem(t.pair.decisionFailed);
    } finally {
      setBusy(false);
    }
  };
  return <Show keyed when={pending()}>{(item) => (
    <aside class="trust-card" role="region" aria-live="polite" aria-label={t.pair.request}>
      <header><Weave /><strong>{item.transfer ? t.pair.transferIncoming : t.pair.request}</strong></header>
      <div>{item.role === "machine" ? t.pair.machine : t.pair.client} · <bdi>{item.name}</bdi></div>
      <Show when={!item.transfer} fallback={<p>{t.pair.firstHint}</p>}>
        <code class="approval-id">{checkDigits(item.challenge)}</code>
        <p>{t.pair.review}</p>
        <Show when={item.role === "client"}><p>{t.pair.clientAccess}</p></Show>
        <Show when={item.role === "machine"}>
          <label class="trust-first">
            <input type="checkbox" disabled={busy() || item.isolated} checked={item.isolated || isolate() === item.challenge}
              onChange={(e) => setIsolate(e.currentTarget.checked ? item.challenge : "")} />
            <span>{t.settings.isolate}<small>{t.settings.isolateHint}</small></span>
          </label>
        </Show>
      </Show>
      <Show when={problem()}><p class="problem">{problem()}</p></Show>
      <div class="form-foot">
        <Button disabled={busy()} onClick={() => decide(item.challenge, false)}>{t.pair.deny}</Button>
        <span class="grow" />
        <Button kind="primary" disabled={busy()} onClick={() => decide(item.challenge, true)}>
          {item.transfer ? t.pair.acceptTransfer : t.pair.accept}
        </Button>
      </div>
    </aside>
  )}</Show>;
}
