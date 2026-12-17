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
npx cf auth create weft --device --scopes account:read user:read workers-scripts.read workers-scripts.write zone.read workers-routes.read workers-routes.write zone-waf.read zone-waf.write dns.read
npm run hub -- init my-weft --domain relay.example.com
```

`check` builds locally without signing in. The named OAuth profile lets
the installer read DNS, manage Workers and routes and install a host-specific
WAF rule. Use a shell without other Cloudflare credentials. To use another
profile name, set `WEFT_CF_PROFILE` and use it in both `cf auth` commands.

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
3. Run `npx cf auth delete weft` when finished to remove the deployment
   profile. The Worker runs independently of the installer.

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
machine, follow [Machines](#machines).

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

Before installing, put `SHA256SUMS.txt`, `SHA256SUMS.txt.sig` and the
selected downloads in one directory. From a trusted checkout of the
matching release, use Python 3.11+ and `minisign`. Replace the example
with the exact filename of each download.

For the 0.1.9 reissue, check out the exact **Build** commit printed on
the release page. An existing local `v0.1.9` tag can still point to the
first build. If using a source archive, add `--manifest-sha256 DIGEST`
to the command with the **SHA256SUMS.txt** digest from the release notes.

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
5. Under **Settings → Machines**, choose the machine and harness. Sign in
   with the CLI or save a provider and select it in a preset. Start a
   thread in the general directory or add a project and pick a model.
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

The reissued 0.1.9 uses **protocol 9** for paged history. Update the
Worker, daemons and clients together. Peers on different protocols
refuse to connect.

- **From 0.1.8** — Connect every retained device on 0.1.8. Confirm that
  the trusted client sees each machine online and finish any move to a
  dedicated hostname. Check data on retired devices before removing them.
  An incomplete device registry stops the upgrade before catalog changes.
  If it stops here, restore the previous Worker with its original bindings,
  finish pairing on 0.1.8 and retry.
- **From the first 0.1.9 (protocol 8)** — Keep your current registration
  and profile. Never downgrade to 0.1.8. Automatic updates skip the same
  version number.

For this reissue, install the packages manually on every device. Match
the **Build** commit and **SHA256SUMS.txt** digest on the release page
when verifying downloads. Both builds have the same filenames and version.
Finish turns, terminal jobs and pending transfers. Keep independent
access to each machine. Stop the daemons before copying their complete
data directories, including keys.
Preserve the matching installers, project files and CLI homes separately.
On the first start from 0.1.8, the daemon builds local indexes before
coming online. Allow time for it to read the existing history. A large
database can take minutes. Keep the process running.
The current client reads **v3 archives only**. Keep the matching app and
keys for any earlier archive. Never run an older daemon on an upgraded
database.

Finish pending transfers in **Settings → Backups** before upgrading.
If a receipt needs an earlier release, keep it and the original project
until you have verified the destination. An unverified receipt cannot
register a project. You can transfer again to a fresh directory.

Existing project paths and native histories stay in place. The machine
workspace groups the projects and threads under the same installation.
Completed tool records stay in the local database. Recovery rewrites
unfinished tool calls in the compact format. Weft omits command lines
and results from display, synchronization, forks and new transcripts.
Native CLI histories can still contain these details.

- In the matching source under `relay/`, run `npm ci`, sign in as above,
  run `npm run hub -- update my-weft` and remove the temporary OAuth profile.
  Keep the same Worker, custom domain, path, `HUB_KEY` and Durable Objects.
- Replace the stopped daemon with the verified binary, then start the
  service. Keep the original profile, user and directories.
- Update each app in place. Check the trusted badge, device network and a
  real session on each machine. A normal update retains pairings.

If this Worker has no custom hostname, use
`npm run hub -- update my-weft --domain relay.example.com` with a free
hostname in the same account. This first binding preserves its path,
devices, keys and Durable Objects. An established hostname stays fixed.
On each stopped machine run `weftd bind-domain relay.example.com` with the
original profile, then start the daemon. On each offline client, open
**Settings → Devices → Connect the same Hub at a new domain**. Enter the
hostname you control and verify it. A failed proof leaves the saved
address unchanged. A new Hub in another account requires fresh pairing.

After reconnecting, check the general directory, project order, sample
messages and files, then create and verify a new v3 backup. Pending sends
whose delivery was uncertain stay available for manual review.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| WebSocket 403 | Verify the domain, private path, WAF and network proxy. |
| No approval prompt | Open the trusted client and check invitation expiry. |
| No machine after pairing | Start the service with the same profile and check its PATH. |
| Memory status unknown | Check the preset's CLI home and project overrides. |
| Restore refused | Check the target, parent directory, exact copy and recovery key. |
