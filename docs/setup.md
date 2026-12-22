# Setting up Weft

One person runs one Cloudflare Worker. Install the app on each device and
`weftd` on each machine that runs agents. Keep a way to reach those machines
outside Weft for updates and recovery.

## Cloud Hub

Use the source matching your [release](../../../releases), Node 24.22+ on
the 24.x line, and a Cloudflare account with Workers, Durable Objects and an
active DNS zone. Choose an unused Worker name and a dedicated, unused
hostname. Enter a hostname without a scheme, port or path. If you manage
several accounts, set `CLOUDFLARE_ACCOUNT_ID` to the intended account.

```sh
cd relay
npm ci
npm run hub -- check my-weft --domain relay.example.com
export CLOUDFLARE_AUTH_USE_KEYRING=true
npx cf auth create weft --device --scopes account:read user:read workers-scripts.read workers-scripts.write zone.read workers-routes.read workers-routes.write zone-waf.read zone-waf.write dns.read
npm run hub -- init my-weft --domain relay.example.com
```

`check` builds locally without signing in. The named OAuth profile lets
the installer read DNS, manage Workers and routes and install a host-specific
WAF rule. Use a shell without other Cloudflare credentials. To use another
profile name, set `WEFT_CF_PROFILE` and use it with `cf auth`.

Run one deployment at a time. The installer checks domain ownership, turns
off workers.dev and previews, and verifies the WAF, Worker bindings and a
live Hub challenge. The WAF blocks paths outside a private 128-bit prefix.
Keep the path private. Leave WebSockets enabled.

### First device

1. Use a client you will keep. Type the Worker domain in Weft, then scan
   the private SVG or paste the matching `.invite` code. The installer
   prints their location under `relay/.cloudflare/` and their UTC expiry.
   Append `--show-qr` to `init` or `invite` to display the QR code in a
   private terminal wide enough to fit it. The code never sets the domain.
2. Confirm this client as the sole approver and keep it open until connected.
   The invitation works once within ten minutes. After a network failure,
   retry on the same device. If the first code expires before enrollment,
   run `npm run hub -- invite my-weft`. This cannot replace a registered
   approver. Delete used invitation and QR files.
3. Keep the named profile in your OS keyring on a trusted deployment
   machine. Set `CLOUDFLARE_AUTH_USE_KEYRING=true` in each new shell.
   Reuse the profile for updates. Delete it with `npx cf auth delete weft`
   when retiring the machine and revoke the credential in Cloudflare.

Each `init`, `update` or `invite` temporarily reserves an empty `weft-lock-…`
name in the account. It has no script, public endpoint or storage. This
prevents simultaneous writes from separate machines. The installer releases
its own reservation after verification or an error. After a hard stop, check
that no deployment is running and verify the active Worker before removing
only the matching empty lock. Never delete the Hub to clear a lock.

If initialization stops at a name reservation, retry `init` in the same
checkout. If the Worker is deployed but its domain is missing, run
`npm run hub -- update my-weft` to finish binding it. Once the domain
works, `invite` can renew an unused first invitation without uploading
code. It leaves an enrollment in progress alone. Never delete the Hub key
or its storage to retry.

### Additional devices

Any paired **client** can create an invitation. Open **Settings → Device
network → Add client** or **Settings → Machines → Add machine**. For a
client, enter the domain separately and scan or paste its code. For a
machine, choose isolation before copying the command. An isolated invitation
cannot be downgraded at approval. Recopy after changing this option. Existing
commands retain their original settings until expiry. See [Machines](#machines).

On the trusted device, compare the role, name and six digits with the
requesting screen. Approve within five minutes. Deny unexpected requests.
Already paired devices work while the approver is offline.

Before replacing the trusted device, pair a new client, select **Transfer
trust** on the current one, then accept on the replacement within five
minutes. Verify its trusted badge before removing the first device. If the
only approval key is lost, create a fresh Hub and [restore a backup](#back-up-and-recover-a-space).
There is no administrator override.

## Downloads

Use the [release assets](../../../releases) for your platform.

| File | Target | Installation |
| --- | --- | --- |
| `weft-server-…-x86_64-unknown-linux-gnu.tar.gz` | Linux x86_64 | Extract `weftd`. Requires glibc 2.35 or newer. |
| `weft-server-…-aarch64-apple-darwin.tar.gz` | Apple Silicon | Extract `weftd`. |
| `weft-server-…-x86_64-pc-windows-msvc.zip` | Windows x64 | Extract `weftd.exe`. |
| `Weft_…-setup.exe` | Windows x64 | Run the installer. SmartScreen may warn about the unsigned publisher. |
| `Weft_….dmg` | Apple Silicon | Drag Weft to Applications. The app is not notarized. |
| `Weft-…-android-arm64.apk` | Android arm64 | Allow installation from your file manager. |
| `Weft-…-ios-arm64-unsigned.ipa` | iPhone or iPad arm64, iOS 16.4+ | Sign with your own Apple identity and provisioning profile. |
| `Weft_….app.tar.gz`, `latest.json` | Desktop updater | Used by the installed app. |

On Windows, the installer asks Explorer to refresh the Weft icon. If the
taskbar still shows the old icon, quit Weft from the tray, reopen the
updated app and check its version. If only the pinned shortcut still has
the old icon, unpin it and pin the running app again.

On macOS, WebKit may ask to use the app’s WebCrypto master key in
Keychain after an update. Weft uses device keys to unlock local pairing
data and encrypted caches. Verify the app and key name before allowing
access. No separate certificate or crypto account is required.

Before installing, put `SHA256SUMS.txt`, `SHA256SUMS.txt.sig` and the
selected downloads in one directory. From a trusted checkout of the
matching release, use Python 3.11+ and `minisign`. Replace the example
with the exact filename of each download.

Use the **Build** commit on the release page. If using a source archive,
pass `--manifest-sha256 DIGEST` with the **SHA256SUMS.txt** digest from
the release notes.

```sh
python3 .github/scripts/verify.py downloads/Weft_0.1.9_aarch64.dmg
```

Only proceed when the command prints **Verified Weft** with the expected
version and every selected filename. It checks the signature, signed
version and each file's SHA-256 digest. Verify the original IPA before
signing it. The pairing screen includes offline license texts. After
pairing, see
**Settings → General → Version and updates → Open source licenses**.

## Machines

1. Install at least one supported CLI. Verify that `codex`, `claude` or
   `agy` runs under the OS account that will run the service.
2. Copy the private join command from **Add machine** and run it on the
   target machine. Compare the six digits there with the trusted client's
   request. The command saves the approved device credential and exits.
3. Start `weftd` again in the same installation. A portable install uses
   `data/` beside the binary. A shared `bin/` or read-only install uses
   `weft/` under the OS user data directory. To choose a profile explicitly,
   supply the same absolute `--data-dir` on every invocation. This is required
   if both locations have an identity. Keep the profile private.
4. Check the machine is online. It connects out and listens only on
   loopback. Configure a user service with the same executable, profile,
   user, home and PATH. On Linux use e.g. `ExecStart=/opt/weft/weftd`
   and `Restart=on-failure`. Keep invitations out of service definitions.
   The daemon accepts `HTTPS_PROXY`. The app needs direct connectivity
   or a system-wide tunnel.
5. Under **Settings → Machines**, select a machine. Sign in to a CLI
   or save a model provider. Choose the harness, account or provider,
   model and effort after adding a project.
   Enter a branch only for a separate Git worktree. See the [guide](guide.md) and
   [security model](security.md) before opening untrusted projects.

### Language servers

The viewer works without a language server. To enable semantic navigation
for trusted working trees, install the server on the machine and give
`weftd` the **absolute executable path** in its service environment.
Restart the daemon after changing its environment. Keep the executable
and its dependencies outside the project.

| Environment variable | Example server | Arguments added by Weft |
| --- | --- | --- |
| `WEFT_LSP_RUST` | `rust-analyzer` | None |
| `WEFT_LSP_PYTHON` | `pyright-langserver` | `--stdio` |
| `WEFT_LSP_CPP` | `clangd` | Disable config, background indexing and clang-tidy |
| `WEFT_LSP_SHELL` | `bash-language-server` | `start` |
| `WEFT_LSP_TYPESCRIPT` | `typescript-language-server` | `--stdio` |
| `WEFT_LSP_GO` | `gopls` | None |

A language server runs as the daemon user and can execute project code.
It starts on demand. A cold index or missing toolchain can limit results.

## Back up and recover a space

1. Finish active turns, sync drafts, pause other writers and connect all
   participating machines. Choose **Settings → Backups → New backup**.
   Keep the app open. Check the saved location and counts of skipped files
   and missing native conversations. See [backup contents](security.md#client-archives).
2. The client keeps the five newest completed local copies. Before changing
   devices or reinstalling, export the `.weft` file and select **Restore →
   Show recovery key** for that copy. Store the key separately. Losing both
   the original local key and the recovery key makes the copy unreadable.
3. To change Cloudflare accounts, deploy a new Hub and pair again. For
   a full restore, pair an empty daemon, choose the source machine in
   the backup and enter a new absolute destination whose parent exists.
   Each project and worktree gets its own directory. Repeat per machine.
4. To re-pair an original machine to a new Hub, stop the daemon and keep
   a private copy of its complete data directory. Append `--replace-pairing`
   and `--data-dir <original-absolute-path>` to the new **Add machine**
   command. Check the six digits, approve, then restart with the same
   data directory. Choose **Index only** and leave the restore directory blank.
   For an ordinary update keep the existing pairing. If registration failed
   after a full restore, retry **Index only** with the same restore path.
   Keep the original data in place. The daemon must verify the receipt.
5. Check the projects, session content, attachments, CLI logins, provider
   settings and a real turn before removing any source data. Review
   [project transfer](guide.md#moving-a-project-between-machines) to copy
   one project instead.

## Updating

In **Settings → General → Version and updates**, use the refresh button next
to the client version to check GitHub even if the Hub has an older result.
You can also check before pairing. On Windows and macOS, save your work
and choose **Update and restart**. The installer can skip intervening
client releases. Run the Mac app from Applications, outside its disk image.
On Android, choose **Update**, allow installs from Weft if prompted, then
return to Weft and tap again to confirm with Android. If you prefer, open
the selected release in a browser and verify the download manually.
On iOS, sign the IPA yourself. If an older client cannot update, verify
and install the current package in place once. Server storage upgrades
have separate requirements.

Protocol 11 binds isolation to invitations and gives each cross-machine
command a single-use ticket. A running agent can use the OS permissions
of other paired machines without a client prompt. Isolate any machine
that should not participate before upgrading. Upgrade the Worker, daemons
and clients together. Different protocol versions refuse to connect. Keep
the Hub bindings, device identities, profiles, threads and version 3 backups.
Provider addresses and keys remain on the machine.

If your catalog still contains persistent command grants, your presets
carry provider IDs or your installation predates synchronized stashes,
finish the upgrade with v0.1.17 first. Verify the threads and take a new
backup. To recover a v3 backup with provider settings on presets, restore
it with v0.1.17 and export a fresh copy. Later builds reject these older
layouts without rewriting them.

Finish active turns, terminal jobs and pending transfers.
Keep independent access to each machine. Verify downloads and back up
the data directories, keys, project files and CLI homes. Stop the daemon
before copying its database. Keep the original installation and a verified
v3 backup until you have checked the update. If Weft rejects a storage
layout, preserve the original files and recover into a fresh profile.
It does not import plaintext messages from client storage.

- In the matching source under `relay/`, run `npm ci`, reuse the keyring
  profile and run `npm run hub -- update my-weft`. Sign in again only
  if the credential is missing or expired.
  Keep the same Worker, custom domain, path, `HUB_KEY` and Durable Objects.
- Replace the stopped daemon with the verified binary, then start the
  service. Keep the original profile, user and directories.
- Update each app in place. Check the trusted badge, device network and a
  real session on each machine. A normal update retains pairings.

A new Hub in another account requires fresh pairing and
[recovery](#back-up-and-recover-a-space).

After reconnecting, check the registered directories, project order, sample
messages and files, then create and verify a new v3 backup. Pending sends
whose delivery was uncertain stay available for manual review.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| WebSocket 403 | Verify the domain, private path, WAF and network proxy. |
| No approval prompt | Open the trusted client and check invitation expiry. |
| No machine after pairing | Start the service with the same profile and check its PATH. |
| Memory status unknown | Check the CLI home and project overrides. |
| Restore refused | Check the target, parent directory, exact copy and recovery key. |
