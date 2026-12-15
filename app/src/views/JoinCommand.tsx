// The command that brings one more machine in.

import { createEffect, createSignal, onCleanup } from "solid-js";
import type { JSX } from "@solidjs/web";

import { control } from "../lib/cloud";
import { bareRelay } from "../lib/tunnel";
import { approvals, hub } from "../state/hub";
import { t } from "../strings";
import { Button } from "./ui";

export function JoinCommand(): JSX.Element {
  const [copied, setCopied] = createSignal(false);
  const [bare, setBare] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [problem, setProblem] = createSignal("");
  const [invitation, setInvitation] = createSignal("");
  const [dedicated, setDedicated] = createSignal(false);
  let expiry: number | undefined;
  let reset: number | undefined;
  let closed = false;
  let generation = 0;
  createEffect(() => approvals()?.generation, () => {
    generation++;
    setCopied(false);
    setInvitation("");
    setBare(false);
  });
  onCleanup(() => {
    closed = true;
    window.clearTimeout(expiry);
    window.clearTimeout(reset);
  });
  const command = (token: string) =>
    `weftd${dedicated() ? " --dedicated" : ""} --relay ${bareRelay(hub.pairing?.relay ?? "")} --invite ${token}`;
  const copy = async () => {
    const pairing = hub.pairing;
    if (!pairing?.privateKey || busy()) return;
    const mine = generation;
    setBusy(true);
    setProblem("");
    try {
      const result = await control(pairing.relay, pairing.privateKey, { type: "invite_machine", token: pairing.token });
      if (closed || generation !== mine) return;
      if (result.type !== "invitation") throw new Error();
      window.clearTimeout(expiry);
      window.clearTimeout(reset);
      setCopied(false);
      setBare(false);
      setInvitation(result.code);
      expiry = window.setTimeout(() => { setInvitation(""); setBare(false); }, 600000);
      try {
        await navigator.clipboard.writeText(command(result.code));
        if (closed || generation !== mine) return;
        setCopied(true);
        reset = window.setTimeout(() => setCopied(false), 2000);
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
      <label>
        <input type="checkbox" checked={dedicated()} disabled={busy()}
          onChange={(event) => { setDedicated(event.currentTarget.checked); setCopied(false); }} />
        {t.join.dedicated}
      </label>
      {dedicated() && <p class="muted">{t.join.dedicatedHint}</p>}
      <pre class="command">{command(bare() ? invitation() : "••••")}</pre>
      <div class="form-foot">
        <Button disabled={busy()} onClick={copy}>{copied() ? t.join.copied : t.join.copy}</Button>
        <span class="muted">{problem() || t.join.invitation}</span>
      </div>
    </>
  );
}
