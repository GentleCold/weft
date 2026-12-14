// First run: join a hub with a pairing code, pasted or read with the camera.
// The code says where the hub listens and lets this device in once. A device
// the hub refuses is here too, and an app that is too old for the hub finds
// its update here: it reaches the settings no more.

import { createSignal, For, onCleanup, onSettled, Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import { join, readCode } from "../lib/pairing";
import { canScan, watchQr } from "../lib/scan";
import { bareRelay } from "../lib/tunnel";
import { hub, keepRelease } from "../state/hub";
import { addHub, hubs, switchHub } from "../state/pairing";
import { draftsSynced } from "../state/sessions";
import { t } from "../strings";
import { AppUpdate } from "./AppUpdate";
import { Button, Field, Weave } from "./ui";

export function SavedHubs(): JSX.Element {
  const [problem, setProblem] = createSignal("");
  const choose = (id: string) => {
    if (!draftsSynced()) return setProblem(t.settings.waitDraft);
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
  const [code, setCode] = createSignal("");
  const [problem, setProblem] = createSignal("");
  const [joining, setJoining] = createSignal(false);
  const [scanning, setScanning] = createSignal(false);

  let closed = false;
  onCleanup(() => { closed = true; });
  const use = async (text: string) => {
    if (joining()) return;
    if (!draftsSynced()) return setProblem(t.settings.waitDraft);
    const read = readCode(text);
    if (!read) return setProblem(t.pair.badCode);
    setProblem("");
    setJoining(true);
    const joined = await join(read);
    if (closed) return;
    setJoining(false);
    if (!draftsSynced()) return setProblem(t.settings.waitDraft);
    if ("token" in joined) {
      try {
        return addHub({ relay: read.relay, token: joined.token }, label());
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
          <SavedHubs />
        </Show>
        <Field label={t.pair.code} hint={t.pair.codeHint}>
          <input
            class="pair-code"
            value={code()}
            placeholder="XXXXX-XXXXX-XXXXX-…"
            onInput={(event) => setCode(event.currentTarget.value)}
            autocapitalize="characters"
            autocomplete="off"
            spellcheck={false}
            required
          />
        </Field>
        <Show when={problem() || (hub.status === "rejected" && t.pair.rejected(hub.reason))}>
          {(text) => <p class="problem">{text()}</p>}
        </Show>
        <Show when={!props.embedded}><AppUpdate /></Show>
        <div class="form-foot">
          <Show when={canScan}>
            <Button onClick={() => (setProblem(""), setScanning(true))} disabled={joining()}>
              {t.pair.scan}
            </Button>
          </Show>
          <span class="grow" />
          <Button kind="primary" type="submit" disabled={joining()}>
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
