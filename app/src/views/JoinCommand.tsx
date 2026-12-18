// The command that brings one more machine in.

import { createEffect, createSignal, onCleanup } from "solid-js";
import type { JSX } from "@solidjs/web";

import { writeText } from "../lib/clipboard";
import { control } from "../lib/cloud";
import { bareRelay } from "../lib/tunnel";
import { approvals, hub } from "../state/hub";
import { t } from "../strings";
import { Button, Icon } from "./ui";

export function JoinCommand(): JSX.Element {
  const [isolated, setIsolated] = createSignal(false);
  const [copied, setCopied] = createSignal(false);
  const [bare, setBare] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [problem, setProblem] = createSignal("");
  const [invitation, setInvitation] = createSignal("");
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
    `weftd --relay ${bareRelay(hub.pairing?.relay ?? "")} --invite ${token}`;
  const copy = async () => {
    const pairing = hub.pairing;
    if (!pairing || busy()) return;
    const mine = generation;
    setBusy(true);
    setProblem("");
    try {
      const result = await control(pairing.relay, pairing.privateKey, {
        type: "invite_machine", token: pairing.token, isolated: isolated(),
      });
      if (closed || generation !== mine) return;
      if (result.type !== "invitation") throw new Error();
      window.clearTimeout(expiry);
      window.clearTimeout(reset);
      setCopied(false);
      setBare(false);
      setInvitation(result.code);
      expiry = window.setTimeout(() => { setInvitation(""); setBare(false); }, 600000);
      try {
        await writeText(command(result.code));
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
      <label class="trust-first">
        <input type="checkbox" checked={isolated()} disabled={busy()} onChange={(event) => {
          setIsolated(event.currentTarget.checked);
          if (invitation()) setProblem(t.join.recopy);
          setCopied(false);
          setInvitation("");
          setBare(false);
        }} />
        <span>{t.settings.isolate}<small>{t.settings.isolateHint}</small></span>
      </label>
      <pre class="command">{command(bare() ? invitation() : "••••")}</pre>
      <div class="form-foot">
        <Button kind="secondary" disabled={busy()} onClick={copy}>
          <Icon name={copied() ? "check" : "copy"} />{copied() ? t.join.copied : t.join.copy}
        </Button>
        <span class="muted">{problem() || t.join.invitation}</span>
      </div>
    </>
  );
}
