# Setting up Weft

Every step here ends with a check, so the file serves a person and an agent
alike. If you are an agent and your user asked you to set Weft up, read
[If you are an agent](#if-you-are-an-agent) first.

The app's interface is in Chinese; this page names its buttons by what they
mean.

## Cloud Hub

Use a new Worker name and a private SMTP account with implicit TLS and
AUTH PLAIN. The Worker hosts the Hub and the relay. Only the machines
running agents need a daemon. No local Hub, shared token or inbound port
is needed. Use the source tree matching the installed release and Node 22+.

Prepare a private JSON file outside the checkout. Give only the deploying
user permission to read it. The same names can be environment variables.

```json
{
  "SMTP_HOST": "smtp.example.com",
  "SMTP_PORT": "465",
  "SMTP_USER": "sender@example.com",
  "SMTP_PASSWORD": "<app-password>",
  "SMTP_FROM": "sender@example.com",
  "WEFT_VERIFY_EMAIL": "owner@example.com"
}
```

```sh
cd relay
npm ci
npx wrangler login
npx wrangler whoami
npm run hub -- check my-weft /private/mail.json
npm run hub -- init my-weft /private/mail.json
```

1. Check the account before deploying. `check` builds locally with the
   required bindings. It does not send mail. `init` requires an unused name
   and creates a random encryption key and first invitation. Wrangler
   reports the Worker domain. Keep the private invitation file under
   `relay/.wrangler/` out of logs and source control.
2. Enter the Worker domain in the app, paste the invitation and enter
   the eight-digit email code. Delete the used invitation file. Before the
   first pairing, `npm run hub -- invite my-weft` issues a new first code.
   Once paired, use the app to invite other devices. Codes expire after
   ten minutes from issuance and email challenges after five. The first
   device activates after saving its credentials and connecting. If that
   fails, issue a new invitation and pair again.
3. In machine settings, copy the join command. Run it on the target
   machine and enter the email code there. Start `weftd` again without
   any credentials, using the same data directory. Check that the machine
   appears online and can list a directory. In Connection and updates,
   revoke devices individually or restrict a machine's transfers.
4. Use `npm run hub -- update my-weft` for code updates and
   `npm run hub -- mail my-weft /private/mail.json` to change mail.
   Existing secret bindings are retained. Never replace `HUB_KEY` on a
   populated Hub. For an account change, follow [backup and recovery](#back-up-and-recover-a-space).
   A Cloud Hub sends notifications to connected clients. The local Hub's
   optional push URL and single-room firewall rule do not apply here.

## Local Hub and relay

Use the following numbered steps only for a self-hosted Rust Hub. This
legacy topology still shares its token among paired devices. When moving
to a Worker, upgrade the local Hub, daemons and client before exporting.

## What you set up

| Part | Where it runs | How often |
| --- | --- | --- |
| Relay | your Cloudflare account | once |
| Hub (`weft-hub`) | one machine that stays on | once |
| Daemon (`weftd`) | every machine that runs agents | once per machine |
| App | your Windows, macOS, Android and iOS devices | once per device |

The hub, the daemons and the apps reach each other only through the relay.
Nothing listens on the network, so there is no port to open and no firewall
rule to add. Each machine needs a way out to the relay on port 443: a
direct route, or an HTTP proxy (see step 3).

The hub, the daemons and the apps of one release speak one protocol
version. Install and upgrade them together; a side that speaks another
version is refused, with a message that says so.

## Downloads

From the [releases](../../../releases):

| File | Holds | Notes |
| --- | --- | --- |
| `weft-server-…-x86_64-unknown-linux-gnu.tar.gz` | hub and daemon, Linux x86_64 | needs glibc 2.35 or newer (Ubuntu 22.04) |
| `weft-server-…-aarch64-apple-darwin.tar.gz` | hub and daemon, macOS on Apple Silicon | if macOS refuses to start them, run `xattr -c weft-hub weftd` |
| `weft-server-…-x86_64-pc-windows-msvc.zip` | hub and daemon, Windows x86_64 | |
| `Weft_…-setup.exe` | app, Windows | not signed: SmartScreen asks once, "More info" → "Run anyway" |
| `Weft_….dmg` | app, macOS on Apple Silicon | not notarized: after installing, run `xattr -cr /Applications/Weft.app` once |
| `Weft-…-android-arm64.apk` | app, Android (arm64) | allow the browser or file manager to install apps when it asks |
| `Weft-…-ios-arm64-unsigned.ipa` | app, iPhone or iPad (arm64) | sign it with your own Apple identity and provisioning profile before installing; not for the simulator |
| `Weft_….app.tar.gz`, `latest.json` | what an installed app updates itself from | not for installing by hand |

## 1. The relay

Once per user. Skip it when you already have a relay.

It needs Node 22 or newer and the source of the release, on any machine: it
does not have to be the hub's. The free plan of Cloudflare is enough for
one person.

```
gh repo clone <owner>/weft -- --depth 1 --branch v<version>
cd weft/relay && npm ci
npx wrangler login
npx wrangler deploy --domain relay.example.com
```

- `npx wrangler login` opens a browser. Over SSH or in a container, use
  `npx wrangler login --device` and open the address it prints.
- `--domain` serves the relay from a domain you keep on Cloudflare. Without
  it you get an address of the form `weft-relay.<account>.workers.dev`,
  which some networks do not reach and which cannot be fenced (step 8).
- **Check**: `curl -s https://<relay address>/` prints `weft relay`.

The relay address in the steps below is the bare host name, such as
`relay.example.com`.

## 2. The programs

Unpack the server archive for the machine (see [Downloads](#downloads))
into a directory of its own and put that directory on the `PATH`:

```
gh release download --repo <owner>/weft --pattern 'weft-server-*-x86_64-unknown-linux-gnu.tar.gz'
mkdir -p ~/weft
tar -xzf weft-server-*.tar.gz --strip-components=1 -C ~/weft
echo 'export PATH="$HOME/weft:$PATH"' >> ~/.profile && . ~/.profile
```

- The programs keep everything they write in `data/` beside themselves, so
  `~/weft` is the whole installation (see
  [Where Weft keeps its files](#where-weft-keeps-its-files)).
- For another kind of machine or an older glibc, build from source: stable
  Rust, then `cargo build --release` in the repository root (see
  [development.md](development.md)).
- **Check**: `weft-hub --version` and `weftd --version` print the release's
  version.

## 3. The hub

On the machine that stays on:

```
weft-hub --relay <relay address>
```

It remembers the relay, so later runs are just `weft-hub`.

- **Behind a proxy.** If `curl -s https://<relay address>/` works only with
  a proxy, start the hub and the daemon with that proxy in their
  environment: `HTTPS_PROXY=http://host:port`. It has to be an HTTP proxy;
  SOCKS is not supported. The log then says
  `going to the relay through the proxy at host:port`. The CLIs that the
  daemon starts inherit the variable: if the model provider should be
  reached straight, name its host in `NO_PROXY`.
- **Check**: its log has a line from `weft_common::relay` that says
  `listening in the relay at wss://<relay address>`, and no
  `relay link lost` after it. `curl -s http://127.0.0.1:7717/health` prints
  `ok`.

## 4. The daemon

On every machine that should run agents. On the hub's machine:

```
weftd --relay <relay address> --token "$(weft-hub token)"
```

On another machine, with the token that `weft-hub token` prints on the
hub's machine:

```
weftd --relay <relay address> --token <token>
```

It remembers both, so later runs are just `weftd`. For the next machine, a
paired app has the command ready: Settings → Add a machine shows it with
the relay filled in and copies it with the token.

- The daemon offers the CLIs it finds on its `PATH`: `claude`, `codex`,
  `agy`. Start it with the `PATH` of the shell where those work. If its log
  says `none of claude, codex, agy is on PATH`, fix that first.
- **Check**: its log says `connected to the hub (weft <version>)`.
  `curl -s http://127.0.0.1:7718/health` prints `ok`.

`weft-hub --help` and `weftd --help` list the remaining options (data
directory, the name a machine is shown by, the local listen address).

## 5. Keep them running

Both are plain foreground programs; any supervisor will do. Run each once
by hand first (steps 3 and 4), so the relay and the token are remembered;
the supervisor then starts them without arguments.

With systemd, as user units in `~/.config/systemd/user/`:

```ini
# weft-hub.service
[Unit]
Description=Weft hub

[Service]
ExecStart=%h/weft/weft-hub
Restart=on-failure

[Install]
WantedBy=default.target
```

```ini
# weftd.service
[Unit]
Description=Weft daemon

[Service]
# What `echo $PATH` prints in the terminal where the CLIs work.
Environment=PATH=/home/you/.local/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=%h/weft/weftd
Restart=on-failure

[Install]
WantedBy=default.target
```

```
systemctl --user enable --now weft-hub weftd
loginctl enable-linger "$USER"     # keep them running while you are logged out
```

- The daemon looks for the CLIs on its `PATH` when it starts, and the CLIs
  it runs inherit its environment. A service does not get the `PATH` of
  your shell, which is why the unit sets it.
- Behind a proxy, both units need
  `Environment=HTTPS_PROXY=http://host:port`, and the daemon's `NO_PROXY`
  if you set one.
- Stop the copies you started by hand before enabling the units.
- **Check**: `systemctl --user is-active weft-hub weftd` prints `active`
  twice, and `journalctl --user -u weftd -n 20` shows
  `connected to the hub`.

## 6. The app

Install the app from the release page (see [Downloads](#downloads)). With
it open, run on the hub's machine:

```
weft-hub pair
```

Enter your Worker domain in the app, for example `relay.example.com`.
Then scan the QR code or paste the text after `Pairing code:`. The app
checks the domain before opening a connection. A code for a different
Worker is rejected without contacting it. Each code works once within ten
minutes. On an already paired device, open Settings → Add a device to
make another code. Saved hubs reconnect without re-entering their domain.

- **Check**: the app shows the machines of step 4 as online in settings.

## 7. In the app

1. **Providers.** Under Models, choose the machine and add a named
   provider. Enter its HTTPS address and API key. Use the model list
   button to test the connection. If the machine needs an exit, add the
   same provider address on the exit machine too. The key stays on the
   originating machine. Existing bots can keep their previous settings.
2. **Project, bot and session.** Add a directory and a bot to the machine.
   Enter an absolute path or a path under `~/`. Saving creates missing
   directories on the selected machine. Existing directories keep their
   contents. Choose the bot's agent, model and either an account or a
   provider on that machine. Start a session from a directory, leave the
   branch blank to work there and select the effort under the message box.
3. **Notifications.** The app asks for leave to show them at the first
   message you send; settings has the same switch. For a phone, also set a
   push address there (see the [guide](guide.md#across-devices)).

## 8. Fence the relay (optional)

Anyone who knows the relay's address can send it requests, and each one
counts against the Cloudflare plan's daily allowance (see
[security.md](security.md)). With the relay on a domain of your own, one
rule in Cloudflare turns away every request that does not name your hub's
room, before it reaches the relay.

1. On the hub's machine, print the rule's expression:

   ```
   weft-hub fence
   ```

   It prints one line of this form:
   `(lower(http.host) eq "relay.example.com" and not starts_with(http.request.uri.path, "/<room>/"))`

2. In the Cloudflare dashboard, open the domain, then Security → Security
   rules → Create rule → Custom rules. (In the older dashboard: Security →
   WAF → Custom rules → Create rule.)
3. Give the rule a name, choose "Edit expression" beside the expression
   preview and paste the line. Under "Then take action", choose Block.
   Select Deploy.

- **Check**: `curl -s -o /dev/null -w '%{http_code}\n' https://<relay address>/`
  prints `403`. The hub's log shows no `relay link lost` after the rule
  went in, and the app still connects.
- The room is derived from the token. After `weft-hub token --new`, put
  what `weft-hub fence` prints then into the rule. A rule left from the old
  token blocks everything, and the hub's log says
  `the relay refused this hub's room`.
- To undo it, switch the rule off or delete it.
- The free plan allows five custom rules; this is one of them. A relay on a
  `workers.dev` address cannot have one.

## Back up and recover a space

1. Bring every machine online. Finish turns and let drafts sync. Pause
   other changes, including direct use of the CLIs. In Settings → Connection
   and updates choose **Encrypted backup**. Enter a unique passphrase of at
   least 12 characters. Save it separately. There is no password reset.
2. Keep the app open. Check the local path and any missing-history warning.
   Copy the completed `.weft` file off this device. The client keeps five
   completed copies. Each machine contributes its index, Weft conversations,
   drafts, queues, referenced uploads, provider settings and the native
   histories it could find. Save project directories, worktrees, CLI
   configuration and account logins separately. The daemon remaps per-bot
   `CODEX_HOME` and `CLAUDE_CONFIG_DIR` overrides under `restored-homes/`
   in its data directory. Restore custom CLI settings there separately.
3. On a replacement machine or another Cloudflare account, pair a new
   client and a clean daemon. Recreate working directories at the same
   paths. Choose **Restore**, open a trusted archive, unlock it and select
   the original space and the newly paired target. Repeat for each machine.
   Verify the original CLI histories and sign in to the CLIs as needed.
   Recheck project permissions before running any agents.
   On the same cloud hub, revoke the previous machine before selecting
   it for replacement. The project, bot and session identifiers must match
   exactly. If the index has changed, use a separate hub to recover the
   older snapshot without overwriting newer entries.
4. If the data was restored but the Hub did not acknowledge registration,
   verify the target and retry **Index only**. The target database must
   have a matching export or restore receipt among its last five records.
   The session rows recorded at export or restore must still exist. If any
   are missing, restore the full backup to an empty machine.
   Check messages, attachments, bots, recycle bin and a new turn before
   retiring the old installation.
   Keep the old data and matching programs available for rollback.

Cloud hubs use one Durable Object per deployment. Local replication and
plaintext snapshot creation have been retired. The local Hub still accepts
`verify` and `restore` for trusted legacy snapshots with the same protocol.
Protect those files like credentials. Never serve the same legacy identity
from two hosts.

## Updating

**Before updating a replicated local Hub to 0.1.7**, stop replication,
disable standby startup and save both data directories and the old binaries.
Use the primary alone for migration. This release removes the standby
commands and plaintext snapshot creation. Leave the standby on its previous
version until you have verified recovery. Protocol 5 is unchanged. Upgrade
the clients, daemons and local Hub before exporting to the Worker.

**0.1.6 uses protocol 5, incompatible with 0.1.5.** Finish running turns,
back up each data directory and upgrade every app, daemon and hub together.
Keep the old binaries and matching data copies for rollback. Older hubs
without a backup command should be stopped before copying their data.

From 0.1.6, connection settings can install signed server updates. Upgrade
idle machines before the hub. Agent CLI updates are separate: check manually
or opt into a daily check and update for each supported CLI on a machine.

When a device connects, the hub asks GitHub which release is the newest, at
most once a day, and tells the apps. If the app, the hub or a machine is
older, the settings button carries a dot and settings says what to do:

- **Windows and macOS app**: Update and restart downloads the new version,
  checks its signature, installs it and starts the app again. The download
  uses the system's proxy settings.
- **Android app**: Download the package opens the new APK in the browser.
  The system installs it over the old app; the pairing and the settings
  stay.
- **iOS app**: open the release page, download the unsigned IPA and sign it
  again with the same identity and app identifier. An unsigned file cannot
  be installed directly. Installation on a physical device is not yet verified.
- **Hub and daemon**: on their machine,

  ```
  weft-hub update      # or `weftd update` where only the daemon is installed
  systemctl --user restart weft-hub weftd
  ```

  `update` replaces the Weft programs in its own directory with those of
  the newest release, after checking that the new ones start on this
  machine. It goes through `HTTPS_PROXY` when that is set.

Nothing replaces itself unasked: a restart of the daemon ends the turn that
is running, and the app would close under your hands. A hub that cannot
reach GitHub says nothing about releases.

An app that is too old for the hub does not get as far as the settings: the
hub turns it away, and the app's first screen says why and offers the same
update. For that the hub must be 0.1.5 or newer, and so must the app; an
older app is installed anew from the release's page.

- **Check**: `weft-hub --version` and `weftd --version` print the new
  version, and after the restart the logs show it too
  (`connected to the hub (weft <version>)`).
- Deploy the relay again when the release notes say the relay changed.
- Without `update` (a machine no release is built for, or a release from
  before 0.1.2), install the new release as in step 2.

## Where Weft keeps its files

| What | Where |
| --- | --- |
| hub and daemon: the databases, the token, attachments sent to a session | `data/` beside the two programs |
| Windows app: the pairing, the settings, the sessions kept on the device, the WebView's caches | `data\` in the folder the app is installed in |
| macOS app: the same | under `~/Library` (`WebKit` and `Caches`, each in `app.weft.client`); the system's WebView decides this |
| Android app: the same | the app's own storage; the system settings clear it |
| worktrees made for sessions | `.weft/worktrees/` in the project's repository |

- `--data-dir` (or `WEFT_DATA_DIR`) gives the hub and the daemon another
  directory.
- The hub and the daemon use `weft` under the user data directory instead
  (`~/.local/share/weft`, `~/Library/Application Support/weft`,
  `%APPDATA%\weft`) in three cases: an installation from before 0.1.3 has
  its files there, the programs are in a `bin` directory they share with
  other programs, or they may not write in their own directory.
- To bring an installation from before 0.1.3 into one directory, stop both
  programs, then:

  ```
  mkdir -p ~/weft
  mv ~/.local/bin/weft-hub ~/.local/bin/weftd ~/weft/
  mv ~/.local/share/weft ~/weft/data
  ```

  Point the `PATH` and the units' `ExecStart` at `~/weft` and start both
  again.
- The Windows app moves what earlier releases kept in
  `%LOCALAPPDATA%\app.weft.client` into its folder the first time 0.1.3
  starts. An app installed for all users cannot write in its folder and
  stays with the old place. Uninstalling leaves `data` unless "Delete the
  application data" is ticked.
- The CLIs keep their sessions and settings where they do without Weft.

## When something is wrong

`curl -s -o /dev/null -w '%{http_code}\n' https://<relay address>/` shows
whether this machine reaches the relay: it prints `200`, or `403` when the
relay is fenced.

| Message | Meaning | What to do |
| --- | --- | --- |
| `this hub has no relay yet` | the hub was never started with `--relay` | start it once with `--relay <relay address>` |
| `first run: pass --relay … and --token …` | the daemon has no relay or no token yet | give both once |
| `cannot reach the relay`, `the relay did not answer` | no route to the relay from this machine | try the `curl` above; fix the network or the address, or set `HTTPS_PROXY` if it works only through a proxy |
| `cannot reach the proxy at …`, `the proxy at … refused the tunnel` | the proxy in `HTTPS_PROXY` is down, or does not let this through | try the `curl` above with `-x http://host:port`; fix the proxy or the variable |
| `… is not an http:// proxy; it is left out` | the variable names a SOCKS proxy | give the proxy's HTTP port instead |
| `the other end is not listening in the relay` | the hub is down, uses another relay, or has another token than this daemon | check the hub's log; compare the relay addresses; if the token was replaced, `weftd --token <token>` once |
| `the relay refused this hub's room` | a Cloudflare rule blocks the room: the fence was made for another token | put what `weft-hub fence` prints into the rule (step 8) |
| `protocol mismatch … upgrade the older side` | two releases are mixed | install one release everywhere |
| a turn fails with `Weft: this machine's model requests leave through the machine …, and that did not work: …` | the machine picked as the way out is offline, runs a weftd from before this existed, or does not reach the provider itself | start or update weftd there and check the provider from that machine, or pick another way out under Machines in settings |
| a terminal stays at "connecting" | the machine is offline, or its weftd is from before terminals existed | start or update weftd on that machine |
| the app says the pairing code was used or ran out | a code works once, for ten minutes | `weft-hub pair` again |
| `cannot learn which release is the newest`, `cannot download …` | no route to github.com from this machine, or the newest release is from before `update` existed | check `curl -sI https://github.com`; set `HTTPS_PROXY` if it works only through a proxy; otherwise install the release by hand (step 2) |
| `the release's … does not start on this machine` | the release is built for a newer system (glibc) than this one; nothing was replaced | build the new version from source (step 2) |

If a device is lost: stop the hub, run `weft-hub token --new`, start the hub, run
`weftd --token <new token>` once on every daemon's machine, pair every
device again, and renew the fence if there is one (step 8).

## If you are an agent

Your user asked you to set up Weft on this machine. Do the steps above that
apply, run the check after each, and report what you ran and what it
showed. Do not say a step works without its check.

Ask the user only what you cannot find out yourself:

1. **What this machine is**: the hub, a daemon, or both. One machine can be
   both.
2. **The relay.** If the user has one, its address. If not, the domain to
   serve it from (a domain the user keeps on Cloudflare), or leave to use
   the `workers.dev` address.
3. **The token**, when this machine is a daemon and the hub is elsewhere.

Rules:

- **The token is a password.** Do not write it into a unit file, a script,
  a repository, a commit or a message to anyone but the user. The hub and
  the daemon remember it themselves. On the hub's machine, pass it by
  command substitution (`"$(weft-hub token)"`) and never print it.
- **A pairing code is a password for ten minutes.** Show it to the user and
  nobody else, and make it only when the user is ready to pair. Give them
  the line `Pairing code: …` exactly as printed, or the QR code above it.
- **Cloudflare belongs to the user.** The user logs in: give them the
  address that `npx wrangler login --device` prints. Stay on the free plan:
  do not upgrade the plan or add a payment method. If a command asks for
  either, stop and tell the user. The rule of step 8 is the user's to add:
  give them the expression and the steps.
- **Ask before `sudo`** and before changing system settings. Nothing here
  needs either.
- **Ask before a restart.** A restart of the daemon ends the turn that is
  running.
- The app is the user's part: installing it, pairing, and step 7. Without
  systemd, ask the user how they want the programs kept running.
