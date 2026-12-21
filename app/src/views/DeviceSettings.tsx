// The Hub authenticates clients and daemons. Only clients can invite peers.
import { createEffect, createSignal, For, onCleanup, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { pendingWork } from "../lib/cache";
import { control } from "../lib/cloud";
import { delayText, reasonOf } from "../lib/format";
import { bareRelay } from "../lib/tunnel";
import type { DeviceInfo } from "../proto";
import { approvals, hub, newPairing, recoveryCount, restoreConnection, unpair } from "../state/hub";
import { pendingTransfers } from "../state/projectTransfer";
import { outbox } from "../state/outbox";
import { content, draftsSynced } from "../state/sessions";
import { confirm, hasUnfinishedWork, setDialog } from "../state/ui";
import { ownVersion } from "../state/update";
import { t } from "../strings";
import { NewDomain, SavedConnections } from "./Pair";
import { Button, Icon, IconButton, QrCode } from "./ui";

function Devices(props: { active: boolean }): JSX.Element {
  const [devices, setDevices] = createSignal<DeviceInfo[]>([]);
  const [sent, setSent] = createSignal(false);
  let expiry: number | undefined;
  onCleanup(() => window.clearTimeout(expiry));
  createEffect(() => approvals()?.transfer_until, (until) => {
    window.clearTimeout(expiry);
    const remaining = (until ?? 0) * 1000 - Date.now();
    setSent(remaining > 0);
    if (remaining > 0) expiry = window.setTimeout(() => setSent(false), remaining);
  });
  const trusted = () => approvals()?.trusted === true;
  const [busy, setBusy] = createSignal(false);
  const [problem, setProblem] = createSignal("");
  let refreshPending = false;
  const update = async (action: { type: "devices" } | { type: "revoke" | "transfer_trust"; id: string } |
    { type: "isolate"; id: string; isolated: boolean }) => {
    const pairing = hub.pairing;
    if (!pairing || hub.status !== "online") return;
    if (busy()) {
      if (action.type === "devices") refreshPending = true;
      return;
    }
    if (action.type === "revoke" && !await confirm(t.settings.revokeHint, t.settings.revoke)) return;
    if (action.type === "isolate" && action.isolated && hub.machines.some((m) =>
      (m.id === action.id && m.via) || m.via === action.id) &&
      !await confirm(t.settings.isolateRoute, t.settings.isolate)) return;
    if (action.type === "transfer_trust") {
      const name = devices().find((d) => d.id === action.id)?.name;
      if (!name || !await confirm(t.pair.transferHint(name), t.pair.transfer)) return;
    }
    setBusy(true);
    setProblem("");
    try {
      const result = await control(pairing.relay, pairing.privateKey, { ...action, token: pairing.token });
      if (result.type !== "devices") throw new Error();
      setDevices(result.devices);
    } catch {
      setProblem(t.settings.devicesError);
    } finally {
      setBusy(false);
    }
  };
  createEffect(busy, (inFlight) => {
    if (!inFlight && refreshPending) {
      refreshPending = false;
      void untrack(() => update({ type: "devices" }));
    }
  });
  createEffect(() => props.active ? Math.min(...devices().map((item) => item.pending_until ?? Infinity)) : Infinity, (until) => {
    if (!Number.isFinite(until)) return;
    const timer = window.setTimeout(() => void update({ type: "devices" }), Math.max(1000, until * 1000 - Date.now() + 500));
    return () => window.clearTimeout(timer);
  });
  createEffect(() => props.active && hub.status === "online" ? approvals()?.revision : undefined, (revision) => {
    if (revision !== undefined) void untrack(() => update({ type: "devices" }));
  });
  const group = (role: DeviceInfo["role"]) => devices().filter((device) => device.role === role);
  const nodes = (role: DeviceInfo["role"]) => (
    <div class="network-tier">
      <h3>{role === "client" ? t.pair.client : t.settings.daemons}<small>{group(role).length}</small></h3>
      <div class="network-nodes">
        <For each={group(role)} keyed={(item) => item.id}>{(device) => {
          const machine = () => hub.machines.find((one) => one.id === device().id);
          const isolated = () => !!machine()?.endpoint?.isolated;
          const online = () => hub.status === "online" && (role === "machine" ? machine()?.online :
            Object.hasOwn(hub.clients, device().id));
          const version = () => machine()?.version || hub.clients[device().id] || (device().current && ownVersion());
          const exit = () => hub.machines.find((one) => one.id === machine()?.via);
          const label = () => machine()?.name || device().name;
          return <details class="network-node">
            <summary>
              <span class="network-mark">
                <Icon name={role === "machine" ? "machine" : /Android|iPhone|iPad/.test(label()) ? "phone" : "client"} />
              </span>
              <span class="network-name">
                <span class="network-title">
                  <strong>{label()}</strong>
                  <Show when={device().current}><small>{t.settings.thisDevice}</small></Show>
                </span>
                <small>
                  <span class={{ "network-dot": true, online: online() }} />
                  {device().pending_until ? t.settings.activating : online() ? t.settings.online : t.settings.offline}
                  <Show when={version()}> · {version()}</Show>
                  <Show when={online() && content.delays[device().id] !== undefined}>
                    {" · "}{delayText(content.delays[device().id])}
                  </Show>
                </small>
              </span>
              <Show when={device().trusted}><small class="chip chip-on">{t.pair.trusted}</small></Show>
              <Show when={isolated()}><small class="network-lock"><Icon name="lock" />{t.settings.isolatedState}</small></Show>
              <Icon name="chevron" />
            </summary>
            <div class="network-info">
              <dl class="network-fields">
                <dt>{device().pending_until ? t.settings.validUntil : t.settings.added}</dt>
                <dd>{new Date((device().pending_until ?? device().added) * 1000).toLocaleString()}</dd>
                <dt>{t.settings.deviceId}</dt>
                <dd><code>{device().id.slice(0, 8)}</code></dd>
                <Show when={machine()}>{(node) => <>
                  <dt>{t.settings.os}</dt>
                  <dd>{t.settings.osName(node().os)}</dd>
                  <Show when={node().clis.length}>
                    <dt>{t.preset.cli}</dt>
                    <dd>{node().clis.map((cli) => t.cli[cli]).join(" / ")}</dd>
                  </Show>
                </>}</Show>
                <Show when={exit()}>{(via) => <><dt>{t.settings.via}</dt><dd>{via().name}</dd></>}</Show>
              </dl>
              <Show when={machine()?.endpoint && (isolated() || trusted())}>
                <span>{t.settings.isolateHint}</span>
              </Show>
              <Show when={trusted() && hub.status === "online" && !device().current}>
                <div class="network-actions">
                  <Show when={machine()?.endpoint}>
                    <Button disabled={busy()} onClick={() => update({ type: "isolate", id: device().id, isolated: !isolated() })}>
                      {isolated() ? t.settings.isolated : t.settings.isolate}
                    </Button>
                  </Show>
                  <Show when={role === "client" && !device().pending_until}>
                    <Button disabled={busy()} onClick={() => update({ type: "transfer_trust", id: device().id })}>
                      {t.pair.transfer}
                    </Button>
                  </Show>
                  <Button kind="danger" disabled={busy()} onClick={() => update({ type: "revoke", id: device().id })}>
                    {t.settings.revoke}
                  </Button>
                </div>
              </Show>
            </div>
          </details>;
        }}</For>
      </div>
    </div>
  );
  return <>
    <div class="network-map">
      <Show when={devices().length} fallback={<p role="status" class="muted">{problem() || t.chat.loading}</p>}>
        <div class="network-bridge">
          <span class="network-mark"><Icon name="shuttle" /></span>
          <span class="network-name">
            <strong>{t.settings.cloudHub} <small>{hub.version}</small></strong>
            <code>{bareRelay(hub.pairing?.relay ?? "")}</code>
          </span>
          <Show when={hub.delay !== null} fallback={<small>{t.settings.offline}</small>}>
            <span class="chip chip-on" title={t.link.hubDelay}>{delayText(hub.delay!)}</span>
          </Show>
          <IconButton icon="refresh" disabled={busy() || hub.status !== "online"} label={t.settings.refreshDevices}
            onClick={() => update({ type: "devices" })} />
        </div>
        {nodes("client")}
        {nodes("machine")}
        <Show when={!group("machine").length}><p class="muted">{t.settings.noMachines}</p></Show>
      </Show>
    </div>
    <Show when={!devices().length && problem()}>
      <Button disabled={busy() || hub.status !== "online"} onClick={() => update({ type: "devices" })}>
        {t.settings.refreshDevices}
      </Button>
    </Show>
    <Show when={sent() && trusted()}><p role="status">{t.pair.transferSent}</p></Show>
    <p class="muted">{trusted() ? t.settings.networkHint : t.pair.ownerOnly}</p>
    <Show when={problem() && devices().length}><p class="problem">{problem()}</p></Show>
  </>;
}

export function DeviceSettings(props: { active: boolean }): JSX.Element {
  const [problem, setProblem] = createSignal("");
  const [switching, setSwitching] = createSignal(false);
  const change = async (next?: { id: string; domain: string }) => {
    if (switching()) return;
    if (!next && approvals()?.trusted) return setProblem(t.settings.transferFirst);
    if (hasUnfinishedWork()) return setProblem(t.pair.unfinishedTabs);
    if (!draftsSynced()) return setProblem(t.settings.waitDraft);
    if (outbox.list.length) return setProblem(t.settings.pendingMessages);
    setSwitching(true);
    setProblem("");
    try {
      if ((await pendingTransfers()).length) return setProblem(t.project.finishFirst);
      if (next) {
        if (await confirm(t.pair.switchConfirm(next.domain, next.id.slice(-6)), t.pair.switchDevice)) {
          setProblem(await restoreConnection(next.id));
        }
      } else {
        const { retired } = await pendingWork();
        const action = retired ? t.settings.discardAndUnpair : t.settings.unpair;
        if (await confirm(t.settings.unpairConfirm(retired), action) && hub.pairing) {
          setProblem(await unpair(hub.pairing) ?? "");
        }
      }
    } catch {
      setProblem(t.settings.clearFailed);
    } finally {
      setSwitching(false);
    }
  };
  // The code that lets one more device in, shown until it runs out.
  const [invite, setInvite] = createSignal<{ code: string; qr: string[]; seconds: number } | null>(null);
  const [inviteProblem, setInviteProblem] = createSignal("");
  let expiry: number | undefined;
  let generation = 0;
  onCleanup(() => { generation++; window.clearTimeout(expiry); });
  createEffect(() => approvals()?.generation, () => {
    generation++;
    window.clearTimeout(expiry);
    setInvite(null);
  });
  const [creating, setCreating] = createSignal(false);
  const addDevice = async () => {
    if (creating()) return;
    setCreating(true);
    const mine = ++generation;
    setInviteProblem("");
    try {
      const made = await newPairing();
      if (mine !== generation) return;
      window.clearTimeout(expiry);
      setInvite(made);
      expiry = window.setTimeout(() => setInvite(null), made.seconds * 1000);
    } catch (error) {
      if (mine === generation) setInviteProblem(t.settings.addDeviceFailed(reasonOf(error)));
    } finally {
      setCreating(false);
    }
  };
  return (
    <section class="form section">
      <div class="form-foot">
        <h3>{t.settings.devices}</h3>
        <span class="grow" />
        <Button kind="primary" disabled={creating() || hub.status !== "online"} onClick={addDevice}>
          {creating() ? t.settings.waiting : t.settings.addDevice}
        </Button>
      </div>
      <Show when={problem()}><p role="alert" class="problem">{problem()}</p></Show>
      <Show when={invite()}>
        {(made) => (
          <div class="invite">
            <QrCode rows={made().qr} label={t.settings.qr} />
            <div class="invite-text">
              <code class="invite-code">{made().code}</code>
              <p class="muted">{t.settings.addDeviceHint(Math.round(made().seconds / 60))}</p>
            </div>
          </div>
        )}
      </Show>
      <Devices active={props.active} />
      <NewDomain disabled={switching()} />
      <SavedConnections disabled={switching()} select={change} />
      <div class="form-foot">
        <Show when={recoveryCount()}>
          <Button onClick={() => setDialog({ kind: "recovery" })}>{t.recovery.recover} · {recoveryCount()}</Button>
        </Show>
        <span class="grow" />
        <Button kind="danger" disabled={switching()} onClick={() => change()}>{t.settings.unpair}</Button>
      </div>
      <Show when={inviteProblem()}>{(text) => <p class="problem">{text()}</p>}</Show>
    </section>
  );
}
