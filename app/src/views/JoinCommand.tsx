// The command that brings one more machine in.

import { createSignal, Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import { DEFAULT_HUB_PORT } from "../proto";
import { hub } from "../state/hub";
import { t } from "../strings";
import { Button } from "./ui";

/** The command a machine joins this hub with. The token shows as dots and
 *  the button copies the command with the token in it. A device that cannot
 *  copy shows the token instead, to be copied by hand. */
export function JoinCommand(): JSX.Element {
  const [copied, setCopied] = createSignal(false);
  const [bare, setBare] = createSignal(false);
  const address = () => {
    const at = hub.pairing?.hub;
    if (!at) return "";
    return at.port === DEFAULT_HUB_PORT ? at.host : `${at.host}:${at.port}`;
  };
  // A device on the hub's own machine knows the hub by an address no other machine can use.
  const local = () => ["127.0.0.1", "localhost", "::1"].includes(hub.pairing?.hub.host ?? "");
  const command = (token: string) => `weftd --hub ${address()} --token ${token}`;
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
      <Show when={local()}>
        <p class="muted">{t.join.local}</p>
      </Show>
      <div class="form-foot">
        <Button onClick={copy}>{copied() ? t.join.copied : t.join.copy}</Button>
        <span class="muted">{t.join.secret}</span>
      </div>
    </>
  );
}
