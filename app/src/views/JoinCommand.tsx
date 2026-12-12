// The command that brings one more machine in.

import { createSignal } from "solid-js";
import type { JSX } from "@solidjs/web";

import { bareRelay } from "../lib/tunnel";
import { hub } from "../state/hub";
import { t } from "../strings";
import { Button } from "./ui";

/** The command a machine joins this hub with: the relay the hub listens in
 *  and the token. The token shows as dots and the button copies the command
 *  with the token in it. A device that cannot copy shows the token instead,
 *  to be copied by hand. */
export function JoinCommand(): JSX.Element {
  const [copied, setCopied] = createSignal(false);
  const [bare, setBare] = createSignal(false);
  const command = (token: string) => `weftd --relay ${bareRelay(hub.pairing?.relay ?? "")} --token ${token}`;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(command(hub.pairing?.token ?? ""));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setBare(true);
    }
  };
  return (
    <>
      <pre class="command">{command(bare() ? (hub.pairing?.token ?? "") : "••••")}</pre>
      <div class="form-foot">
        <Button onClick={copy}>{copied() ? t.join.copied : t.join.copy}</Button>
        <span class="muted">{t.join.secret}</span>
      </div>
    </>
  );
}
