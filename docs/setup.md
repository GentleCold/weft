# Setting up Weft

Install the client on your devices and one daemon on each machine that
runs agents. Use one personal Cloudflare Hub. Keep a way to reach the
machines outside Weft during migration.

## Cloud Hub

Use the source matching your [release](../../../releases), Node 24.22+
on the 24.x line, and a Cloudflare account with Workers, Durable Objects
and Zero Trust. Enable One-time PIN under Zero Trust login methods. Pick
an unused Worker name and replace the example email with your own. The
local check builds the Worker without a login.

```sh
cd relay
npm ci
npm run hub -- check my-weft
npx cf auth create weft --device --scopes account:read user:read workers-scripts.read workers-scripts.write access-app.read access-app.write access-policy.read access-policy.write access-idp.read access-org.read
WEFT_APPROVER=owner@example.com npm run hub -- init my-weft
```

The named profile grants the deployment tool access to Workers and
Access applications. With multiple accounts set `CLOUDFLARE_ACCOUNT_ID`
before deployment. The command looks up the workers.dev domain in that
account. A single Worker serves the Hub, relay and approval page.

The installer creates a self-hosted [Cloudflare Access application](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/app-paths/)
for the Worker hostname and **/weft/approve** under Zero Trust → Access →
Applications. Choose **Emails** with one exact address and One-time PIN.
**Email domain** admits every mailbox at that domain. Leave Worker-wide
Access off. Its scope covers all traffic or only previews. Neither choice
protects only the approval page. Avoid overlapping applications covering the
whole host. An anonymous visit to `/weft/approve` must lead to a login,
while a normal HTTP request to `/weft/v1` must return 426.

If setup stopped after creating the Worker, fix the reported problem and
resume with `WEFT_APPROVER=owner@example.com npm run hub -- invite my-weft`.
Keep the existing Worker and encryption key.

Enter the main Worker domain in Weft and paste the invitation from the
private `relay/.cloudflare/*.invite` file named by the command. It expires
after ten minutes. If the first client has yet to join, run
`npm run hub -- invite my-weft` to replace an expired invitation.
Remove the used file. Invite subsequent devices from **Settings →
Connection and updates**.

Open the approval page, sign in with the email PIN, compare the request
ID with Weft and click **Approve device**. If the browser lost the ID,
copy it from Weft. Return to Weft within five minutes. Only the requesting
device can claim the approval. Never approve a request you did not start.
On a temporary deployment machine run `npx cf auth logout --profile weft`
and remove the named profile with `npx cf auth delete weft`.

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
   join command. Run it on the machine and verify the request in the
   browser as above. The command saves a device credential and exits.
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
Keep `HUB_KEY` intact. The authenticated relay requires protocol 6. Upgrade
the app, daemons and Worker together. Only an existing Linux Hub control
connection uses protocol 5 during export.

For a cloud installation predating Access, set `WEFT_APPROVER` on the
first update. Keep each paired device's local storage and the daemon's
`identity.enc`. On the first signed connection the device proves it still
holds its original X25519 key. Its machine ID and sessions stay in place.
Replace outstanding invitations. After verifying the upgrade, remove any
obsolete SMTP secrets from the Worker and revoke the old mail password.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Worker not reachable or WebSocket 403 | Check the main domain, proxy and Access scope. Only `/weft/approve` needs browser login. |
| No approval page | Check the Access application path, exact email policy and One-time PIN login method. |
| No machine after pairing | Start the daemon again with the same data directory. Inspect its log and service PATH. |
| Memory state unknown | Update the daemon and check the selected bot's CLI home and project overrides. |
| Restore refused | Check the destination is empty, the parent exists, and the selected copy and recovery key match. |
