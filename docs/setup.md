# Setting up Weft, for an agent

You are an AI agent, and your user asked you to set up Weft on this machine.
This file tells you what to do, what to leave to the user, and how to check
each step. The [README](../README.md) describes the same setup for a person;
where the two differ, the README is right and this file is out of date.

## What you are setting up

| Part | Where it runs | What you do |
| --- | --- | --- |
| Relay | the user's Cloudflare account, once | deploy it, after the user logs in |
| Hub (`weft-hub`) | one machine that stays on | install, start, keep running |
| Daemon (`weftd`) | every machine that runs agents | install, join, keep running |
| App | the user's Windows, macOS and Android devices | nothing: the user installs it and pairs |

The hub, the daemons and the apps reach each other only through the relay.
Nothing listens on the network, so there is no port to open and no firewall
rule to add. Each machine needs a way out to the relay on port 443: a
direct route, or an HTTP proxy (see step 3).

## Ask first

Ask the user only what you cannot find out yourself:

1. **What this machine is**: the hub, a daemon, or both. One machine can be
   both.
2. **The relay.** If the user has one, its address. If not, the domain to
   serve it from (a domain the user keeps on Cloudflare, such as
   `relay.example.com`), or leave to use the `workers.dev` address.
3. **The token**, when this machine is a daemon and the hub is elsewhere.
   The user gets it with `weft-hub token` on the hub's machine.

## Rules

- **The token is a password.** Do not write it into a unit file, a script, a
  repository, a commit or a message to anyone but the user. The hub and the
  daemon remember it themselves. On the hub's machine, pass it by command
  substitution (`"$(weft-hub token)"`) and never print it.
- **A pairing code is a password for ten minutes.** Show it to the user and
  nobody else, and make it only when the user is ready to pair.
- **Cloudflare belongs to the user.** The user logs in. Stay on the free
  plan: do not upgrade the plan or add a payment method. If a command asks
  for either, stop and tell the user.
- **Ask before `sudo`** and before changing system settings. Nothing here
  needs either.
- **Keep the versions together.** The hub, the daemons and the apps of one
  release speak one protocol version. Install the same release everywhere.
- **Report what you ran and what it showed.** Do not say a step works
  without its check.

## 1. The relay (once per user)

Skip this when the user already has a relay.

It needs Node 22 or newer and the source of the release, on any machine: it
does not have to be the hub's.

```
gh repo clone <owner>/weft -- --depth 1 --branch v<version>
cd weft/relay && npm ci
npx wrangler login
npx wrangler deploy --domain relay.example.com
```

- `npx wrangler login` opens a browser for the user. Over SSH or in a
  container, use `npx wrangler login --device` and give the user the address
  and the code it prints.
- Leave out `--domain` to get an address of the form
  `weft-relay.<account>.workers.dev`. Some networks do not reach those.
- **Check**: `curl -s https://<relay address>/` prints `weft relay`.

The relay address in the steps below is the bare host name, such as
`relay.example.com`.

## 2. The programs

Download the server archive of the latest release for this machine:

| Machine | File |
| --- | --- |
| Linux x86_64 (glibc 2.35 or newer) | `weft-server-v<version>-x86_64-unknown-linux-gnu.tar.gz` |
| macOS on Apple Silicon | `weft-server-v<version>-aarch64-apple-darwin.tar.gz` |
| Windows x86_64 | `weft-server-v<version>-x86_64-pc-windows-msvc.zip` |

```
gh release download --repo <owner>/weft --pattern 'weft-server-*-x86_64-unknown-linux-gnu.tar.gz'
tar -xzf weft-server-*.tar.gz
mkdir -p ~/.local/bin
install -m 755 weft-server-*/weft-hub weft-server-*/weftd ~/.local/bin/
```

- On macOS, if the system refuses to start them:
  `xattr -c ~/.local/bin/weft-hub ~/.local/bin/weftd`.
- For another machine or an older glibc, build from source: stable Rust,
  then `cargo build --release` in the repository root.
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
  daemon starts inherit the variable, so ask the user whether their model
  provider should go through the proxy too; if not, name its host in
  `NO_PROXY`.
- **Check**: its log has a line from `weft_common::relay` that says
  `listening in the relay at wss://<relay address>`, and no
  `relay link lost` after it. `curl -s http://127.0.0.1:7717/health` prints
  `ok`.

## 4. The daemon

On every machine that should run agents. On the hub's machine:

```
weftd --relay <relay address> --token "$(weft-hub token)"
```

On another machine, with the token from the user:

```
weftd --relay <relay address> --token <token>
```

It remembers both, so later runs are just `weftd`.

- The daemon offers the CLIs it finds on its `PATH`: `claude`, `codex`,
  `agy`. Start it with the `PATH` of the shell where those work. If its log
  says `none of claude, codex, agy is on PATH`, fix that first.
- **Check**: its log says `connected to the hub (weft <version>)`.
  `curl -s http://127.0.0.1:7718/health` prints `ok`.

## 5. Keep them running

Both are plain foreground programs. Run each once by hand first (steps 3
and 4), so the relay and the token are remembered; the supervisor then
starts them without arguments.

With systemd, use the two user units in the README's
["Keeping them running"](../README.md#keeping-them-running), then:

```
systemctl --user enable --now weft-hub weftd
loginctl enable-linger "$USER"
```

- The daemon's unit must set `PATH`: put there what `echo $PATH` prints in
  the shell where the CLIs work.
- Behind a proxy, both units need
  `Environment=HTTPS_PROXY=http://host:port`, and the daemon's `NO_PROXY`
  if you set one.
- Stop the copies you started by hand before enabling the units.
- **Check**: `systemctl --user is-active weft-hub weftd` prints `active`
  twice, and `journalctl --user -u weftd -n 20` shows
  `connected to the hub`.

Without systemd, ask the user how they want the programs kept running.

## 6. Hand over to the user

Tell the user to install the app from the release page (`Weft_…-setup.exe`,
`Weft_….dmg`, `Weft-…-android-arm64.apk`). When they have it open, run on
the hub's machine:

```
weft-hub pair
```

Give the user the line `Pairing code: …` exactly as printed, to paste into
the app, or the QR code above it, to scan with the phone app. A code lets
one device in, once, within ten minutes. For each further device the user
makes the next code in the app: Settings → "添加设备" (add a device).

What is left is the user's, in the app:

1. Settings: the address and key of their model provider.
2. A bot: machine, CLI, working directory, model, permission mode.
3. A session under the bot.

## When something is wrong

| Message | Meaning | What to do |
| --- | --- | --- |
| `this hub has no relay yet` | the hub was never started with `--relay` | start it once with `--relay <relay address>` |
| `first run: pass --relay … and --token …` | the daemon has no relay or no token yet | give both once |
| `cannot reach the relay`, `the relay did not answer` | no route to the relay from this machine | check `curl -s https://<relay address>/`; fix the network or the address, or set `HTTPS_PROXY` if it works only through a proxy |
| `cannot reach the proxy at …`, `the proxy at … refused the tunnel` | the proxy in `HTTPS_PROXY` is down, or does not let this through | check `curl -s -x http://host:port https://<relay address>/`; fix the proxy or the variable |
| `… is not an http:// proxy; it is left out` | the variable names a SOCKS proxy | give the proxy's HTTP port instead |
| `the other end is not listening in the relay` | the hub is down, uses another relay, or has another token than this daemon | check the hub's log; compare the relay addresses; if the token was replaced, `weftd --token <token>` once |
| `protocol mismatch … upgrade the older side` | two releases are mixed | install one release everywhere |
| the app says the pairing code was used or ran out | a code works once, for ten minutes | `weft-hub pair` again |
| `cannot learn which release is the newest`, `cannot download …` | no route to github.com from this machine, or the newest release is from before `update` existed | check `curl -sI https://github.com`; set `HTTPS_PROXY` if it works only through a proxy; otherwise install the release by hand (step 2) |
| `the release's … does not start on this machine` | the release is built for a newer system (glibc) than this one; nothing was replaced | build the new version from source (step 2) |

## Upgrading

On the hub's machine and on every daemon's machine:

```
weft-hub update      # or `weftd update` where only the daemon is installed
systemctl --user restart weft-hub weftd
```

`update` replaces the Weft programs in its own directory with those of the
newest release. It checks first that the new ones start on this machine,
and it goes through `HTTPS_PROXY` when that is set. It does not restart
anything: a restart of the daemon ends the turn that is running, so ask the
user when to do it.

- **Check**: `weft-hub --version` and `weftd --version` print the new
  version, and after the restart the logs show it too
  (`connected to the hub (weft <version>)`).
- The user updates the apps: settings shows a button when the app is older
  than the newest release.
- Deploy the relay again when the release notes say the relay changed.
- Without `update` (a machine no release is built for, or a release from
  before 0.1.2), install the new release as in step 2.

If a device is lost: `weft-hub token --new`, restart the hub, run
`weftd --token <new token>` once on every daemon's machine, and have the
user pair every device again.
