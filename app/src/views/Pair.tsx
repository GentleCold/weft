// The domain is chosen by the user, independently of the invitation.

import { createSignal, For, onCleanup, onSettled, Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import { checkDigits, clearEnrollment, control, enroll, invitation } from "../lib/cloud";
import { workerAddress } from "../lib/pairing";
import { openExternal } from "../lib/web";
import { canScan, watchQr } from "../lib/scan";
import { bareRelay } from "../lib/tunnel";
import { PROTOCOL_VERSION } from "../proto";
import {
  cancelLeave, canCancelLeave, hub, leaving, reconnectDomain, replaceDevice, restoreConnection, unreadableWork,
} from "../state/hub";
import { messageCopy, outbox } from "../state/outbox";
import { leavePending, pair, recoverable } from "../state/pairing";
import { draftsSynced, readyToRestart, unsyncedText } from "../state/sessions";
import { hasUnfinishedWork } from "../state/ui";
import { appUpdate } from "../state/update";
import { t } from "../strings";
import { AppUpdate, VersionInfo } from "./AppUpdate";
import { Button, Field, Weave } from "./ui";

function refused(reason: string) {
  if (reason === "check protocol") return t.pair.version;
  return reason === "Invitation expired, used or denied." ? t.pair.inviteFailed : t.pair.rejected(reason);
}

/** A replacement has no cache yet. Keep the previous identity reachable
 *  even if the new Worker never answers the initial handshake. */
export function Connecting(props: { previous: { id: string; domain: string } }): JSX.Element {
  const [failed, setFailed] = createSignal("");
  return <div class="pair">
    <div class="pair-card">
      <div class="pair-brand"><Weave /><h1>Weft</h1></div>
      <p role="status">{hub.status === "suspended" ? t.link.resume : hub.status === "offline" ? t.pair.retrying : t.link.connecting}</p>
      <Show when={failed()}><p role="alert" class="problem">{failed()}</p></Show>
      <NewDomain />
      <Button onClick={async () => setFailed(await restoreConnection(props.previous.id))}>
        {t.pair.restoreConnection(props.previous.domain)}
      </Button>
    </div>
  </div>;
}

export function NewDomain(props: { disabled?: boolean }): JSX.Element {
  const [value, setValue] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [problem, setProblem] = createSignal("");
  let active = true;
  onCleanup(() => { active = false; });
  const change = async () => {
    if (busy() || props.disabled) return;
    const address = workerAddress(value());
    if (!address?.startsWith("wss://")) return setProblem(t.pair.badWorker);
    const ready = () => active && !props.disabled && hub.status !== "online" &&
      !hasUnfinishedWork(true) && readyToRestart();
    if (!ready()) return setProblem(hasUnfinishedWork(true) ? t.pair.unfinishedTabs : t.settings.waitDraft);
    setBusy(true);
    setProblem("");
    try { setProblem(await reconnectDomain(address, ready)); }
    catch { setProblem(t.pair.domainFailed); }
    finally { setBusy(false); }
  };
  return <Show when={hub.pairing && hub.status !== "online" && !leavePending()}>
    <details class="saved-connections">
      <summary>{t.pair.newDomain}</summary>
      <Field label={t.pair.worker} hint={t.pair.domainHint}>
        <input class="mono" value={value()} inputmode="url" autocomplete="off" autocapitalize="off"
          spellcheck={false} maxlength={253} placeholder="relay.example.com" disabled={props.disabled || busy()}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); void change(); }
          }}
          onInput={(e) => { setValue(e.currentTarget.value); setProblem(""); }} />
      </Field>
      <Show when={problem()}><p class="problem" role="alert">{problem()}</p></Show>
      <Button disabled={props.disabled || busy() || !value().trim()} onClick={change}>
        {busy() ? t.link.connecting : t.pair.verifyDomain}
      </Button>
    </details>
  </Show>;
}

export function SavedConnections(props: {
  disabled: boolean;
  select: (entry: { id: string; domain: string }) => void;
}): JSX.Element {
  return <Show when={recoverable().length}>
    <details class="saved-connections">
      <summary>{t.pair.recover}</summary>
      <For each={recoverable()}>{(one) => (
        <Button disabled={props.disabled} onClick={() => props.select(one)}>{one.domain} · {one.id.slice(-6)}</Button>
      )}</For>
    </details>
  </Show>;
}

export function Leaving(): JSX.Element {
  return <div class="pair">
    <div class="pair-card">
      <div class="pair-brand"><Weave /><h1>{t.settings.unpair}</h1></div>
      <Show when={leaving()} fallback={<p role="status">{t.settings.leaving}</p>}>
        {(problem) => <>
          <p role="alert" class="problem">{problem()}</p>
          <div class="form-foot">
            <Show when={canCancelLeave()}>
              <Button onClick={cancelLeave}>{t.common.cancel}</Button>
            </Show>
            <Button kind="primary" onClick={() => location.reload()}>{t.settings.retry}</Button>
          </div>
        </>}
      </Show>
    </div>
  </div>;
}

export function Pair(): JSX.Element {
  const [worker, setWorker] = createSignal("");
  const [alternatives, showAlternatives] = createSignal(false);
  const mismatch = () => hub.status === "rejected" && hub.reason === "check protocol";
  const [replace, setReplace] = createSignal(false);
  const [code, setCode] = createSignal("");
  const [acceptTrust, setAcceptTrust] = createSignal(false);
  const [problem, setProblem] = createSignal("");
  const [pending, setPending] = createSignal<Extract<Awaited<ReturnType<typeof enroll>>, { challenge: string }>>();
  const [joining, setJoining] = createSignal(false);
  const [scanning, setScanning] = createSignal(false);

  const recovery = () => hub.status === "rejected" && (unreadableWork() || !draftsSynced() || outbox.list.length > 0);
  const [discard, setDiscard] = createSignal(false);
  let closed = false;
  let timer: number | undefined;
  let generation = 0;
  const cancel = () => {
    generation++;
    window.clearTimeout(timer);
    setPending(undefined);
    setProblem("");
  };
  onCleanup(() => { closed = true; generation++; window.clearTimeout(timer); });
  const wait = (ticket: NonNullable<ReturnType<typeof pending>>) => {
    const mine = ++generation;
    let expires = Date.now() + 300_000;
    let failures = 0;
    const check = async () => {
      if (mine !== generation) return;
      if (Date.now() >= expires) {
        cancel();
        setProblem(failures ? t.pair.unreachable(bareRelay(ticket.relay)) : t.pair.expired);
        return;
      }
      if (!document.hidden) {
        const result = await control(ticket.relay, ticket.privateKey, {
          type: "verify", challenge: ticket.challenge, verifier: ticket.verifier,
        }).catch(() => undefined);
        if (mine !== generation) return;
        if (!result) {
          // An approved identity can be recovered with the same verifier
          // when the Worker committed it but the reply never arrived.
          if (++failures === 1) expires = Date.now() + 600_000;
          if (failures === 3) setProblem(t.pair.retrying);
        } else if (failures) {
          failures = 0;
          setProblem("");
        }
        if (result && (result.type === "challenge" || result.type === "enrolled") && result.protocol !== PROTOCOL_VERSION) {
          cancel();
          clearEnrollment(ticket.context);
          setProblem(t.pair.version);
          return;
        }
        if (result?.type === "enrolled") {
          setJoining(true);
          try {
            const install = () => pair({
              relay: ticket.relay, token: result.token, privateKey: ticket.privateKey,
            }, ticket.context, discard());
            const blocked = await replaceDevice(discard(), install);
            if (blocked) {
              cancel();
              setJoining(false);
              setProblem(blocked);
            }
          } catch {
            cancel();
            setJoining(false);
            // The sealed challenge remains available for another save attempt.
            setProblem(t.settings.saveFailed);
          }
          return;
        }
        if (result && result.type !== "challenge") {
          cancel();
          clearEnrollment(ticket.context);
          setProblem(result.type === "rejected" ? refused(result.reason) : t.pair.expired);
          return;
        }
      }
      timer = window.setTimeout(check, failures > 3 ? 7500 : 2500);
    };
    if (ticket.first) void check();
    else timer = window.setTimeout(check, 2500);
  };
  const use = async (text: string) => {
    if (joining() || pending()) return;
    if (hub.status === "rejected" && !replace()) return setProblem(t.pair.replace);
    if ((!draftsSynced() || recovery()) && !discard()) return setProblem(t.settings.waitDraft);
    const relay = workerAddress(worker());
    if (!relay) return setProblem(t.pair.badWorker);
    const ticket = invitation(text);
    if (ticket) {
      if (ticket.first && !acceptTrust()) return;
      setJoining(true);
      setProblem("");
      try {
        if (hub.status === "rejected") {
          const blocked = await replaceDevice(discard());
          if (blocked || closed) return setProblem(blocked);
        }
        const result = await enroll(relay, ticket);
        if (closed) return;
        if (!result) return setProblem(t.pair.inviteFailed);
        if ("reason" in result) return setProblem(refused(result.reason));
        setPending(result);
        wait(result);
      } catch {
        if (!closed) setProblem(t.pair.unreachable(bareRelay(relay)));
      } finally {
        if (!closed) setJoining(false);
      }
      return;
    }
    setProblem(t.pair.badCode);
  };
  const scanned = (seen: string) => {
    setCode(seen);
    setAcceptTrust(false);
    if (!invitation(seen)?.first) void use(seen);
  };

  return (
    <div class="pair">
      <form
        class="pair-card"
        onSubmit={(event) => {
          event.preventDefault();
          if (!mismatch() || alternatives()) void use(code());
        }}
      >
        <div class="pair-brand">
          <Weave />
          <h1>Weft</h1>
        </div>
        <Show when={mismatch()} fallback={<p class="pair-slogan">{t.slogan}</p>}>
          <strong class="pair-slogan">{t.pair.update}</strong>
          <p role="status">{t.pair.version}</p>
          <AppUpdate />
          <Show when={!appUpdate()}>
            <Button kind="primary" onClick={() => openExternal("https://github.com/GentleCold/weft/releases/latest")}>
              {t.update.page}
            </Button>
          </Show>
          <button class="link" type="button" aria-expanded={alternatives() ? "true" : "false"}
            disabled={joining() || !!pending()} onClick={() => showAlternatives(!alternatives())}>
            {t.pair.alternatives}
          </button>
        </Show>
        <Show when={!mismatch() || alternatives()}>
          <Show when={recovery()}>
            <Show when={unreadableWork()}><p role="alert" class="problem">{t.settings.unreadableWork}</p></Show>
            <Show when={[unsyncedText(), ...outbox.list.map(messageCopy)].filter(Boolean).join("\n\n")}>
              {(text) => <Field label={t.settings.recoverDraft}><textarea readonly value={text()} /></Field>}
            </Show>
            <label class="trust-first">
              <input type="checkbox" disabled={joining() || !!pending()} checked={discard()}
                onChange={(e) => setDiscard(e.currentTarget.checked)} />
              {t.settings.discardDraft}
            </label>
          </Show>
          <Show when={!pending()} fallback={
            <Show when={!pending()?.first} fallback={<p role="status">{t.pair.joining}</p>}>
              <strong>{t.pair.matchCode}</strong>
              <code class="approval-id">{checkDigits(pending()!.challenge)}</code>
              <p role="status">{t.pair.approveHint}</p>
            </Show>
          }>
            <NewDomain disabled={joining()} />
            <SavedConnections disabled={joining() || recovery() && !discard()} select={async ({ id }) => {
              setJoining(true);
              setProblem(await restoreConnection(id, discard()));
              setJoining(false);
            }} />
            <Show when={hub.status === "rejected"}>
              <label class="trust-first"><input type="checkbox" checked={replace()}
                onChange={(event) => setReplace(event.currentTarget.checked)} />
                <span>{t.pair.replace}</span>
              </label>
            </Show>
            <Field label={t.pair.worker} hint={t.pair.workerHint}>
              <input class="pair-worker mono" value={worker()} maxlength={320} placeholder="relay.example.com"
                onInput={(event) => { setWorker(event.currentTarget.value); setAcceptTrust(false); setProblem(""); }}
                inputmode="url" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck={false}
                required disabled={joining()} />
            </Field>
            <Field label={t.pair.code} hint={t.pair.codeHint}>
              <input
                class="pair-code"
                disabled={joining()}
                value={code()}
                placeholder="W2-…"
                maxlength={1024}
                onInput={(event) => { setCode(event.currentTarget.value); setAcceptTrust(false); setProblem(""); }}
                autocapitalize="characters"
                autocomplete="off"
                spellcheck={false}
                required
              />
            </Field>
            <Show when={invitation(code())?.first}>
              <label class="trust-first">
                <input type="checkbox" checked={acceptTrust()} disabled={joining()}
                  onChange={(event) => setAcceptTrust(event.currentTarget.checked)} />
                <span><strong>{t.pair.first}</strong><br />{t.pair.firstHint}</span>
              </label>
            </Show>
          </Show>
          <Show when={problem() || (hub.status === "rejected" && !mismatch() && refused(hub.reason))}>
            {(text) => <p class="problem">{text()}</p>}
          </Show>
          <Show when={!mismatch()}><AppUpdate /></Show>
          <div class="form-foot">
            <Show when={pending()}>
              <Button disabled={joining()} onClick={cancel}>
                {t.common.cancel}
              </Button>
            </Show>
            <Show when={canScan && !pending()}>
              <Button onClick={() => {
                if (!workerAddress(worker())) return setProblem(t.pair.badWorker);
                setProblem("");
                setScanning(true);
              }} disabled={joining()}>
                {t.pair.scan}
              </Button>
            </Show>
            <span class="grow" />
            <Show when={!pending()}>
              <Button kind="primary" type="submit"
                disabled={joining() || !worker().trim() || !code().trim() || (recovery() && !discard()) ||
                  (!!invitation(code())?.first && !acceptTrust())}>
                {joining() ? t.pair.joining : t.pair.submit}
              </Button>
            </Show>
          </div>
        </Show>
        {import.meta.env.PROD && <VersionInfo />}
      </form>
      <Show when={scanning()}>
        <Scanner onSeen={scanned} onRefused={() => setProblem(t.pair.noCamera)} onClose={() => setScanning(false)} />
      </Show>
    </div>
  );
}

/** The camera over the whole window, until it sees a QR code, the user
 *  turns back or the camera may not be used. It is an entry of the window's
 *  history while it shows, so the system's way back shuts it, and whatever
 *  else shuts it goes that way too. */
function Scanner(props: {
  onSeen: (text: string) => void;
  onRefused: () => void;
  onClose: () => void;
}): JSX.Element {
  let video!: HTMLVideoElement;
  const [zoom, setZoom] = createSignal(1);
  let adjust: ((factor: number) => void) | undefined;
  onSettled(() => {
    // True once the scanner has what it was opened for, or is gone.
    let over = false;
    const end = (tell: () => void) => {
      if (over) return;
      over = true;
      tell();
      history.back();
    };
    const controller = new AbortController();
    void watchQr(video, controller.signal, (text) => end(() => props.onSeen(text)), setZoom)
      .then((change) => { adjust = change; }).catch(() => end(props.onRefused));
    history.pushState({ scanner: true }, "");
    window.addEventListener("popstate", props.onClose);
    return () => {
      over = true;
      window.removeEventListener("popstate", props.onClose);
      controller.abort();
    };
  });
  return (
    <div class="scanner">
      <video ref={video} playsinline muted />
      <div class="scanner-frame" />
      <div class="scanner-foot">
        <button type="button" class="scanner-zoom" title={t.pair.zoom}
          onClick={() => adjust?.(zoom() === 1 ? 1.5 : zoom() === 1.5 ? 2 : 1)}>{zoom()}×</button>
        <p>{t.pair.scanHint}</p>
        <Button onClick={() => history.back()}>{t.common.cancel}</Button>
      </div>
    </div>
  );
}
