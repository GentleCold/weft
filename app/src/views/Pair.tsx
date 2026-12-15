// The domain is chosen by the user, independently of the invitation.

import { createSignal, onCleanup, onSettled, Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import { checkDigits, clearEnrollment, control, enroll, invitation } from "../lib/cloud";
import { workerAddress } from "../lib/pairing";
import { openExternal } from "../lib/markdown";
import { canScan, watchQr } from "../lib/scan";
import { bareRelay } from "../lib/tunnel";
import { hub } from "../state/hub";
import { pair, previousPairing, previousRelay, upgradePath } from "../state/pairing";
import { draftsSynced, unsyncedText } from "../state/sessions";
import { t } from "../strings";
import { AppUpdate } from "./AppUpdate";
import { Button, Field, Weave } from "./ui";

function refused(reason: string) {
  return reason === "Invitation expired, used or denied." ? t.pair.inviteFailed : t.pair.rejected(reason);
}

export function Pair(): JSX.Element {
  const [worker, setWorker] = createSignal("");
  const [prefix, setPrefix] = createSignal("");
  const [code, setCode] = createSignal("");
  const [acceptTrust, setAcceptTrust] = createSignal(false);
  const [problem, setProblem] = createSignal("");
  const [pending, setPending] = createSignal<Extract<Awaited<ReturnType<typeof enroll>>, { challenge: string }>>();
  const [joining, setJoining] = createSignal(false);
  const [scanning, setScanning] = createSignal(false);

  const recovery = () => hub.status === "rejected" && !draftsSynced();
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
  onCleanup(() => { closed = true; cancel(); });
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
        if (result?.type === "enrolled") {
          setJoining(true);
          try {
            await pair({ relay: ticket.relay, token: result.token, privateKey: ticket.privateKey }, ticket.context);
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
    if (!draftsSynced() && !(recovery() && discard())) return setProblem(t.settings.waitDraft);
    const relay = workerAddress(worker());
    if (!relay) return setProblem(t.pair.badWorker);
    const ticket = invitation(text);
    if (ticket) {
      if (ticket.first && !acceptTrust()) return;
      setJoining(true);
      setProblem("");
      try {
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
          void use(code());
        }}
      >
        <div class="pair-brand">
          <Weave />
          <h1>Weft</h1>
        </div>
        <p class="pair-slogan">{t.slogan}</p>
        <Show when={recovery()}>
          <Field label={t.settings.recoverDraft}><textarea readonly value={unsyncedText()} /></Field>
          <label><input type="checkbox" checked={discard()} onChange={(e) => setDiscard(e.currentTarget.checked)} />
            {t.settings.discardDraft}</label>
        </Show>
        <Show when={!pending()} fallback={
          <Show when={!pending()?.first} fallback={<p role="status">{t.pair.joining}</p>}>
            <strong>{t.pair.matchCode}</strong>
            <code class="approval-id">{checkDigits(pending()!.challenge)}</code>
            <p role="status">{t.pair.approveHint}</p>
          </Show>
        }>
          <Show when={hub.pairing?.privateKey && hub.reason === t.pair.pathNeeded}>
            <Field label={t.pair.path} hint={bareRelay(hub.pairing!.relay)}>
              <input class="mono" autocomplete="off" value={prefix()} disabled={joining()}
                onInput={(e) => setPrefix(e.currentTarget.value.trim().toLowerCase())} />
            </Field>
            <Button disabled={joining() || !/^[a-f0-9]{32}$/.test(prefix())} onClick={async () => {
              setJoining(true);
              try { await upgradePath(hub.pairing!, prefix()); }
              catch { setJoining(false); setProblem(t.pair.pathFailed); }
            }}>{t.pair.resume}</Button>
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
        <Show when={problem() || (hub.status === "rejected" && t.pair.rejected(hub.reason))}>
          {(text) => <p class="problem">{text()}</p>}
        </Show>
        <Show when={previousRelay && !pending() && hub.status === "rejected"}>
          <Button disabled={joining() || (recovery() && !discard())} onClick={previousPairing}>
            {t.pair.previous(bareRelay(previousRelay!))}
          </Button>
        </Show>
        <AppUpdate />
        <Show when={hub.status === "rejected" && !hub.release}>
          <Button onClick={() => openExternal("https://github.com/GentleCold/weft/releases/latest")}>{t.update.page}</Button>
        </Show>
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
              disabled={joining() || !worker().trim() || !code().trim() || (!!invitation(code())?.first && !acceptTrust())}>
              {joining() ? t.pair.joining : t.pair.submit}
            </Button>
          </Show>
        </div>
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
  onSettled(() => {
    // True once the scanner has what it was opened for, or is gone.
    let over = false;
    const end = (tell: () => void) => {
      if (over) return;
      over = true;
      tell();
      history.back();
    };
    const started = watchQr(video, (text) => end(() => props.onSeen(text)));
    started.catch(() => end(props.onRefused));
    history.pushState({ scanner: true }, "");
    window.addEventListener("popstate", props.onClose);
    return () => {
      over = true;
      window.removeEventListener("popstate", props.onClose);
      void started.then((stop) => stop()).catch(() => {});
    };
  });
  return (
    <div class="scanner">
      <video ref={video} playsinline muted />
      <div class="scanner-frame" />
      <div class="scanner-foot">
        <p>{t.pair.scanHint}</p>
        <Button onClick={() => history.back()}>{t.common.cancel}</Button>
      </div>
    </div>
  );
}
