// The command that brings one more machine in.

import { createSignal } from "solid-js";
import type { JSX } from "@solidjs/web";

import { control } from "../lib/cloud";
import { bareRelay } from "../lib/tunnel";
import { hub } from "../state/hub";
import { t } from "../strings";
import { Button } from "./ui";

export function JoinCommand(): JSX.Element {
  const [copied, setCopied] = createSignal(false);
  const [bare, setBare] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [problem, setProblem] = createSignal("");
  const [invitation, setInvitation] = createSignal("");
  const [dedicated, setDedicated] = createSignal(false);
  const cloud = () => !!hub.pairing?.privateKey;
  const command = (token: string) =>
    `weftd${cloud() && dedicated() ? " --dedicated" : ""} --relay ${bareRelay(hub.pairing?.relay ?? "")} ${cloud() ? "--invite" : "--token"} ${token}`;
  const credential = () => cloud() ? invitation() : hub.pairing?.token;
  const copy = async () => {
    const pairing = hub.pairing;
    if (!pairing || busy()) return;
    setBusy(true);
    setProblem("");
    let secret = pairing.token;
    try {
      if (cloud()) {
        const result = await control(pairing.relay, { type: "invite_machine", token: pairing.token });
        if (result.type !== "invitation") throw new Error();
        secret = result.code;
        setInvitation(secret);
        window.setTimeout(() => {
          if (invitation() === secret) { setInvitation(""); setBare(false); }
        }, 600000);
      }
      try {
        await navigator.clipboard.writeText(command(secret));
        setCopied(true);
        window.setTimeout(() => setCopied(false), 2000);
      } catch {
        setBare(true);
      }
    } catch {
      setProblem(t.join.failed);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      {cloud() && <label>
        <input type="checkbox" checked={dedicated()} disabled={busy()}
          onChange={(event) => { setDedicated(event.currentTarget.checked); setCopied(false); }} />
        {t.join.dedicated}
      </label>}
      {cloud() && dedicated() && <p class="muted">{t.join.dedicatedHint}</p>}
      <pre class="command">{command(bare() ? (credential() ?? "") : "••••")}</pre>
      <div class="form-foot">
        <Button disabled={busy()} onClick={copy}>{copied() ? t.join.copied : t.join.copy}</Button>
        <span class="muted">{problem() || (cloud() ? t.join.invitation : t.join.secret)}</span>
      </div>
    </>
  );
}
