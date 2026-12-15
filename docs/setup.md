# Setting up Weft

Install the client on your devices and one daemon on each machine that
runs agents. Use one personal Cloudflare Hub. Keep a way to reach the
machines outside Weft during migration.

## Cloud Hub

Use the source matching your [release](../../../releases), Node 24.22+
on the 24.x line and a Cloudflare account with Workers and Durable Objects.
Choose an unused Worker name and a dedicated subdomain on an active zone.
Set `CLOUDFLARE_ACCOUNT_ID` if you have several accounts. The local check
builds without signing in.

```sh
cd relay
npm ci
npm run hub -- check my-weft --domain relay.example.com
npx cf auth create weft --device --scopes account:read user:read workers-scripts.read workers-scripts.write zone.read workers-routes.read workers-routes.write zone-waf.read zone-waf.write dns.read
npm run hub -- init my-weft --domain relay.example.com
```

The named profile lets the installer read DNS and manage Workers, routes
and the zone firewall. Run one installer at a time for the same Worker. One Worker serves the Hub and relay. The installer
checks domain ownership, installs a host-specific WAF block rule and
disables preview and workers.dev URLs. Only paths under a random 128-bit
prefix reach this Worker. Keep the prefix private. Updates reuse it.
If you have no domain, omit `--domain` to use workers.dev. This keeps
the Worker path check but has no zone firewall. Do not put a browser
login in front of WebSockets.

### First device

1. Use a device you will keep, preferably your phone. Enter the domain
   separately in Weft. Scan the private SVG or paste its matching
   `.invite` file from `relay/.cloudflare/`. Confirm that this device
   will be the only one that can approve other devices.
2. Keep Weft open until it connects. The invitation works once for ten
   minutes. After a network failure, retry on the same device with the
   same code. If setup was interrupted or the code expired before the
   first connection, use `npm run hub -- invite my-weft` with the same
   domain and staging options. This cannot replace a registered approver.
   Remove used invitation files and QR codes. The command prints their UTC expiry time.
3. On any paired client, invite another client from **Settings →
   Connection and updates**. On the trusted device compare the request
   type, device and six digits with the new screen. Approve within five
   minutes. Deny unexpected requests. An offline approver does not stop
   paired devices from working.
4. Before uninstalling, pair a replacement client and use **Transfer
   trust** on the current device. Accept on the replacement within five
   minutes. Verify its trusted badge before removing the old device.
   If you lose the only key, deploy a fresh Hub and restore from backup.
   There is no administrator recovery code.

On a temporary deployment machine run `npx cf auth delete weft` when
finished. This signs out the named profile and removes its credentials.

## Downloads

From the [releases](../../../releases):

| File | Holds | Notes |
| --- | --- | --- |
| `weft-server-…-x86_64-unknown-linux-gnu.tar.gz` | daemon, Linux x86_64 | needs glibc 2.35 or newer (Ubuntu 22.04) |
| `weft-server-…-aarch64-apple-darwin.tar.gz` | daemon, macOS on Apple Silicon | if macOS refuses to start it, run `xattr -c weftd` |
| `weft-server-…-x86_64-pc-windows-msvc.zip` | daemon, Windows x86_64 | |
| `Weft_…-setup.exe` | app, Windows | not signed: SmartScreen asks once, "More info" → "Run anyway" |
| `Weft_….dmg` | app, macOS on Apple Silicon | not notarized: after installing, run `xattr -cr /Applications/Weft.app` once |
| `Weft-…-android-arm64.apk` | app, Android (arm64) | allow the browser or file manager to install apps when it asks |
| `Weft-…-ios-arm64-unsigned.ipa` | app, iPhone or iPad (arm64) | sign it with your own Apple identity and provisioning profile before installing; not for the simulator |
| `Weft_….app.tar.gz`, `latest.json` | what an installed app updates itself from | not for installing by hand |

## Machines

1. Install at least one supported CLI on the machine. Check that
   `codex`, `claude` or `agy` works under the OS account running Weft.
2. In **Settings → Machines and agents → Add machine** copy the private
   join command. Run it on the machine and compare the terminal digits
   with the request on the trusted device before approving it. The command saves a device credential and exits.
3. Start `weftd` in the same installation. Its default data directory
   is `data/` beside the binary. Specify the same absolute `--data-dir`
   on every invocation if using another directory. Keep it private.
   The machine should appear online. The daemon makes outbound
   connections. There is no public listening port to open.
4. Configure a user service with the same executable, user, home and
   PATH. On Linux set `ExecStart=/opt/weft/weftd` and `Restart=on-failure`.
   Do not put the invitation in a service definition. An HTTP proxy
   can be supplied through `HTTPS_PROXY`. The client needs a direct
   route or system-wide tunnel.
5. Choose a machine, sign into a CLI or add a model provider, create
   a bot and add a project. An empty branch uses the project directory.
   See [the guide](guide.md) and [security](security.md) before running
   an agent on untrusted code.

## Back up and recover a space

1. Update all daemons and the app. Pause writers, finish turns, sync
   drafts and bring the machines online. Choose **Settings → Connection
   and updates → Encrypted backup**. Keep the app open. Inspect the
   path and skipped counts. Keep independent copies of important files.
2. The client keeps the five newest completed copies and unlocks them
   locally. Before reinstalling or switching devices, select the copy
   in **Restore** and save its recovery key separately. Another device
   needs that key. Losing the original device storage and the key makes
   recovery impossible. Password-based archives cannot be imported.
3. To change Cloudflare accounts, deploy a new Hub and pair again. A new
   machine needs an empty installation and a fresh destination directory
   with an existing parent. Choose a source machine and a destination
   for each restore. Projects and worktrees become separate directories.
   Check file exclusions in [the guide](guide.md#moving-a-project-between-machines).
4. For an existing Linux Hub, export before disconnecting it. Keep
   rollback copies of the daemon data and old Hub. Pair the original
   daemon directory to the Worker, then use **Index only** with the
   destination path blank. A matching backup receipt is required.
   The export saves the former provider and bot overrides on each
   daemon. Verify the model list, routing and a real turn before
   retiring the old service. Never reuse a shared token as a device key.
5. If only registration failed after a full restore, retry **Index only**
   with the original restore path. Check the sessions, files, CLI logins,
   provider settings and access before deleting any source data.

## Updating

Install desktop updates in the app and mobile packages over the existing
app. Finish turns and terminals before running `weftd update` and restarting
the service. On 0.1.7 installations with both the former Hub and daemon
in one folder, manually replace only `weftd` from the new server archive.
Keep the old Hub running through export and verification. The old updater
expects a Hub binary that the new package no longer contains.

To update the Worker, use the matching source release. Run `npm ci` in
`relay`, authenticate as above and run `npm run hub -- update my-weft`.
Keep `HUB_KEY` intact. The authenticated relay requires protocol 7. Upgrade
the app, daemons and Worker together. Only an existing Linux Hub control
connection uses protocol 5 during export.

For an earlier cloud Hub without a path prefix, use `invite` once
instead of `update`. Keep the same hostname, Worker, keys and data.
Claim the trusted role on a fresh client. Enter the 32 hex digits from
`relay/.cloudflare/<id>/my-weft.path` on each existing client. On each stopped
daemon run `weftd --hub-path <prefix>` with its original data directory.
Both verify the saved identity at the original hostname before updating
the path. Remove obsolete approval policies and secrets after verification.

### Sharing a domain during migration

If the existing relay owns the domain and has a single room fence,
append `--domain relay.example.com --alongside old-relay` to the new
Hub command. Keep both flags on subsequent runs. The installer checks
ownership before allowing the new route alongside the old room.
Only for an unused, unprefixed workers.dev Hub, use `invite` with
`--move-from-dev` once to move it to this domain. This disconnects any devices on the previous hostname. Verify the backup,
session index, two-way traffic and machine access before cutover.
After moving the custom domain to the new Worker, run `update` with
`--domain relay.example.com --finish` instead of `--alongside` to remove the temporary route and close the old path.
Check the new connection before deleting the old service and its storage.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Worker not reachable or WebSocket 403 | Check the exact domain, path, zone firewall and network proxy. |
| No approval request | Open the trusted client and check the code and expiry. |
| No machine after pairing | Start the daemon again with the same data directory. Inspect its log and service PATH. |
| Memory state unknown | Update the daemon and check the selected bot's CLI home and project overrides. |
| Restore refused | Check the destination is empty, the parent exists, and the selected copy and recovery key match. |
