// First run and adding a hub share the same domain and code checks.

import { createSignal, For, onCleanup, onSettled, Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import { control, enroll } from "../lib/cloud";
import { join, readCode, workerAddress } from "../lib/pairing";
import { openExternal } from "../lib/markdown";
import { canScan, watchQr } from "../lib/scan";
import { bareRelay } from "../lib/tunnel";
import { hub, keepRelease } from "../state/hub";
import { addHub, hubs, switchHub } from "../state/pairing";
import { draftsSynced, unsyncedText } from "../state/sessions";
import { t } from "../strings";
import { AppUpdate } from "./AppUpdate";
import { Button, Field, Weave } from "./ui";

export function SavedHubs(props: { discard?: boolean }): JSX.Element {
  const [problem, setProblem] = createSignal("");
  const choose = (id: string) => {
    if (!draftsSynced() && !props.discard) return setProblem(t.settings.waitDraft);
    try {
      switchHub(id);
    } catch {
      setProblem(t.settings.saveFailed);
    }
  };
  return <Show when={hubs.length > 1}>
    <div class="form-foot saved-hubs">
      <span class="muted">{t.settings.switchHub}</span>
      <For each={hubs.slice(1)}>{(entry) => (
        <Button onClick={() => choose(entry.id)}>{entry.name} · {bareRelay(entry.relay)}</Button>
      )}</For>
    </div>
    <Show when={problem()}><p class="problem">{problem()}</p></Show>
  </Show>;
}

export function Pair(props: { embedded?: boolean }): JSX.Element {
  const [label, setLabel] = createSignal("");
  const [worker, setWorker] = createSignal("");
  const [code, setCode] = createSignal("");
  const [problem, setProblem] = createSignal("");
  const [pending, setPending] = createSignal<Awaited<ReturnType<typeof enroll>>>();
  const [otp, setOtp] = createSignal("");
  const [joining, setJoining] = createSignal(false);
  const [scanning, setScanning] = createSignal(false);

  const recovery = () => hub.status === "rejected" && !draftsSynced();
  const [discard, setDiscard] = createSignal(false);
  let closed = false;
  onCleanup(() => { closed = true; });
  const use = async (text: string) => {
    if (joining()) return;
    if (!draftsSynced() && !(recovery() && discard())) return setProblem(t.settings.waitDraft);
    const relay = workerAddress(worker());
    if (!relay) return setProblem(t.pair.badWorker);
    const invitation = text.trim().replace(/^w1-/i, "W1-").replace(/[A-F]/g, (letter) => letter.toLowerCase());
    if (/^W1-[a-f0-9]{32}$/.test(invitation)) {
      const ticket = pending();
      setJoining(true);
      setProblem("");
      try {
        if (!ticket) {
          const result = await enroll(relay, invitation);
          if (!closed && result) setPending(result);
          else if (!closed) setProblem(t.pair.inviteFailed);
          return;
        }
        const result = await control(ticket.relay, { type: "verify", challenge: ticket.challenge, otp: otp().trim() });
        if (closed) return;
        if (result.type !== "enrolled") return setProblem(t.pair.otpFailed);
        try {
          await addHub({ relay: ticket.relay, token: result.token, privateKey: ticket.privateKey }, label());
        } catch {
          setPending(undefined);
          setOtp("");
          setCode("");
          setProblem(t.settings.saveFailed);
        }
      } catch {
        if (!closed) setProblem(t.pair.unreachable(bareRelay(relay)));
      } finally {
        if (!closed) setJoining(false);
      }
      return;
    }
    const read = readCode(text, worker());
    if (read === "mismatch") return setProblem(t.pair.mismatch);
    if (!read) return setProblem(t.pair.badCode);
    setProblem("");
    setJoining(true);
    const joined = await join(read);
    if (closed) return;
    setJoining(false);
    if (!draftsSynced() && !(recovery() && discard())) return setProblem(t.settings.waitDraft);
    if ("token" in joined) {
      try {
        return await addHub({ relay: read.relay, token: joined.token }, label());
      } catch {
        return setProblem(t.settings.saveFailed);
      }
    }
    if ("refused" in joined) {
      if (!props.embedded) keepRelease(joined.release);
      setProblem(t.pair.rejected(joined.refused));
    } else if ("spent" in joined) setProblem(t.pair.spent);
    else setProblem(t.pair.unreachable(bareRelay(read.relay)));
  };
  const scanned = (seen: string) => {
    setCode(seen);
    void use(seen);
  };

  return (
    <div class={props.embedded ? "pair-inline" : "pair"}>
      <form
        class="pair-card"
        onSubmit={(event) => {
          event.preventDefault();
          void use(code());
        }}
      >
        <Show when={!props.embedded} fallback={
          <Field label={t.settings.hubName}>
            <input maxlength="48" value={label()} onInput={(event) => setLabel(event.currentTarget.value)} />
          </Field>
        }>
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
          <SavedHubs discard={recovery() && discard()} />
        </Show>
        <Show when={!pending()} fallback={
          <Field label={t.pair.otp} hint={t.pair.otpHint}>
            <input class="pair-otp mono" inputmode="numeric" autocomplete="one-time-code" maxlength={8}
              autofocus required disabled={joining()} value={otp()}
              onInput={(event) => setOtp(event.currentTarget.value.replace(/\D/g, ""))} />
          </Field>
        }>
        <Field label={t.pair.worker} hint={t.pair.workerHint}>
          <input class="pair-worker mono" value={worker()} maxlength={320} placeholder="relay.example.com"
            onInput={(event) => { setWorker(event.currentTarget.value); setProblem(""); }}
            inputmode="url" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck={false}
            required disabled={joining()} />
        </Field>
        <Field label={t.pair.code} hint={t.pair.codeHint}>
          <input
            class="pair-code"
            disabled={joining()}
            value={code()}
            placeholder="XXXXX-XXXXX-XXXXX-…"
            maxlength={1024}
            onInput={(event) => { setCode(event.currentTarget.value); setProblem(""); }}
            autocapitalize="characters"
            autocomplete="off"
            spellcheck={false}
            required
          />
        </Field>
        </Show>
        <Show when={problem() || (hub.status === "rejected" && t.pair.rejected(hub.reason))}>
          {(text) => <p class="problem">{text()}</p>}
        </Show>
        <Show when={!props.embedded}>
          <AppUpdate />
          <Show when={hub.status === "rejected" && !hub.release}>
            <Button onClick={() => openExternal("https://github.com/GentleCold/weft/releases/latest")}>{t.update.page}</Button>
          </Show>
        </Show>
        <div class="form-foot">
          <Show when={pending()}>
            <Button disabled={joining()} onClick={() => { setPending(undefined); setOtp(""); setProblem(""); }}>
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
          <Button kind="primary" type="submit" disabled={joining() || !worker().trim() || !code().trim() || (!!pending() && otp().length !== 8)}>
            {joining() ? t.pair.joining : t.pair.submit}
          </Button>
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
