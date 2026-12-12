<div align="center">

<img src="docs/design/logo.svg" width="112" alt="Weft logo">

# Weft

**Switch devices, not sessions.**

A personal workbench for coding agents: Claude Code, Codex and Antigravity,
driven from Windows, macOS and Android.

English | [简体中文](README.zh-CN.md)

![Platforms: Windows, macOS, Android](https://img.shields.io/badge/platforms-Windows%20%7C%20macOS%20%7C%20Android-88d0f5?style=flat-square&labelColor=1c1c1c)
![Built with Rust, Tauri 2 and SolidJS](https://img.shields.io/badge/built%20with-Rust%20%C2%B7%20Tauri%202%20%C2%B7%20SolidJS-fabfe0?style=flat-square&labelColor=1c1c1c)
![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-fdedae?style=flat-square&labelColor=1c1c1c)

[In a session](#in-a-session) ·
[Across devices](#across-devices) ·
[How it fits together](#how-it-fits-together) ·
[Getting started](#getting-started) ·
[Network and security](#network-and-security) ·
[Limits](#limits) ·
[Building](#building-from-source)

</div>

![A session: a diagram, an image from the agent's machine, a formula, the files the turn changed, and the workspace panel with the session's changes](docs/screenshots/session.png)

Agents run on one or more machines. Every client shows the same bots,
sessions and status, so you can start a task at your desk and pick it up on
your phone.

The name: on a loom the warp threads stay fixed and the weft travels across
them. Here the machines and agents stay put, and you move across them from any
device.

## In a session

<p align="center">
  <img src="docs/screenshots/question.png" width="41%" alt="The agent asks, in a session with a worktree of its own; a queued message waits above the message box">
  <img src="docs/screenshots/diff.png" width="41%" alt="The diff of a file the turn changed">
  <img src="docs/screenshots/phone.png" width="12.8%" alt="The same session on a phone">
</p>

- **Queue.** A message sent while the agent works waits in a queue above the
  message box. When the turn ends well, the oldest queued message starts the
  next one. A queued message can be withdrawn, or sent at once, which stops
  the running turn. After a failed or stopped turn the queue waits for you.
- **Questions.** When the agent asks (Claude Code's `AskUserQuestion`,
  Codex's user-input request), the session shows a form: pick options or
  type an answer.
- **Side questions.** `/btw <question>` asks a copy of the conversation. The
  answer appears above the message box, on every device, until you dismiss
  it; the running turn is not interrupted and the conversation keeps no
  record of it. Claude Code and Codex.
- **Forks.** "分叉" (fork) in a session's ⋯ menu makes a second session of
  the same bot that starts with a copy of the conversation as it stands.
  From there the two go their own ways: neither hears what the other is
  told. The fork works in the same directory, and in the same worktree if
  the session has one. Claude Code and Codex.
- **Going back.** The arrow beside one of your messages (under the pointer,
  or after a tap on the message) takes the session back to before it: that
  message and everything after it leave the session and the CLI's
  conversation, and its text returns to the message box. Files the agent
  changed stay as they are. Claude Code and Codex.
- **Your messages at the side.** Once a session holds two of your messages,
  ticks run down the left edge of the conversation, one per message, the
  one in view longer. A tick under the pointer shows its message and how
  the answer starts; a click goes there.
- **Side by side.** "向右分屏" (split right) in the same menu opens a pane
  beside the session; the next session you pick in the list fills it.
  Ctrl+click (⌘+click) on a session opens it in a pane of its own. The
  window shows as many panes as fit and brings the rest back when it
  widens; the workspace panel follows the pane you are in. The layout
  belongs to the device.
- **Slash commands.** A message that is a slash command of the CLI, such as
  `/compact` or `/context`, is passed to it. Claude Code's output is shown
  in the session.
- **Rendering.** Markdown, highlighted code, math (`$..$`, `$$..$$`) and
  Mermaid diagrams.
- **Steps.** The thoughts and tool calls of a turn show while the agent
  works. Once it has moved on they read as one line, such as "执行 2 · 编辑
  1" (2 commands run, 1 edit), with the failed ones counted; a click opens
  them again.
- **Images and files.** When the agent refers to a file on its machine by
  absolute path, an image is shown in place and any other file opens in a
  viewer, with a download button. Images from the web are shown as links.
- **Changes.** A file edit shows its diff with line numbers. Each finished
  turn lists the files it changed.
- **Directories and worktrees.** A session starts in its bot's directory, or
  in one you name, and stays there. It can also get a git worktree of its
  own: the machine checks a branch out under `.weft/worktrees/` in the
  repository, so several sessions can change one repository at the same
  time. Deleting the session removes the worktree if nothing in it is
  uncommitted, and the branch if nothing on it is unmerged.
- **Workspace panel** (the button at the right of the title bar):
  the files the session changed, the images and files the agent handed over,
  the directory tree, git status and recent commits with their diffs, and
  the skills and plugins the CLI loads. Plugins of Claude Code and
  Antigravity and skills of Codex can be switched on and off there.

## Across devices

- **Same state.** Bots, sessions, status and unread marks come from the hub.
  A session's items, its queue, its side question and the text typed into
  its message box come from its daemon. Every device shows them alike: type
  half a message at your desk and finish it on your phone.
- **Read means seen.** A session whose turn ended, failed or waits for your
  answer is marked unread until someone looks at it. Looking takes the
  session on screen, the window in front and a touch or keypress within the
  last two minutes. A window left open with nobody at it reads nothing.
- **Notifications.** The hub decides which device tells you about such a
  session. While you are at a device, only that device shows a notification,
  and none if the session is the one you are looking at. While you are at no
  device, every device shows one. A turn that ends only to start the next
  queued message raises nothing.
- **Push address.** A phone's system may freeze the app, and a frozen app
  hears nothing. With a push address set in settings, the hub also posts the
  notice there while you are at no device. It speaks
  [ntfy](https://ntfy.sh)'s format (a `POST` with the text as the body and
  the title in a `Title` header), so the address of an ntfy topic works as
  it is: subscribe to the topic in the ntfy app on the phone. Whoever knows
  the topic can read the notices, so give it a long random name.

## How it fits together

![Architecture: the app talks to the hub for state and to each daemon for session content, each through the relay](docs/design/architecture.png)

| Part | Runs on | Built with | Role |
| --- | --- | --- | --- |
| Hub (`weft-hub`) | one always-on machine | Rust: tokio, axum, SQLite | Source of truth for machines, bots, sessions, status and the provider. Sends each client a snapshot, then changes, and decides which device is told about a session. |
| Daemon (`weftd`) | every machine that runs agents | Rust: tokio, axum, SQLite | Starts the agent CLIs in their structured mode, turns what they do into session items, stores the items and serves them to clients. |
| App | Windows, macOS, Android | Tauri 2 shell, SolidJS client | Shows a session as messages, steps (thoughts and tool calls), diffs, plans, questions and permission prompts, live. |
| Relay (`relay/`) | your Cloudflare account | TypeScript: a Worker with one Durable Object | Where the app, the hub and the daemons meet. Joins two connections and passes what they send, which it cannot read. |

A bot is a machine plus a CLI plus a default directory and launch options
(model, permission mode, environment). A bot can have any number of sessions.

The hub carries the control plane only. Session content travels between the
client and the daemon that owns the session. Every item has a position and a
version, so a client that reconnects asks for what changed after the last
version it holds.

No part listens on the network. The hub and every daemon keep a connection
to the relay, and whoever wants one of them meets it there: an app, or a
daemon that reports to the hub. Devices and machines can be on any network
that reaches the relay, and there is no port to open. What passes through
is encrypted from end to end with a key the relay never holds.

The diagram is a capture of `docs/design/architecture.html`.

## Getting started

Download from the [releases](../../releases), or build from source (below).
To have an agent do the setup, give it
[docs/agent-setup.md](docs/agent-setup.md): the same steps, written for an
agent, with a check after each one.
The hub, the daemons and the apps of one release speak the same protocol
version, so install and upgrade them together; a side that speaks another
version is refused, with a message that says so.

| File | Holds | Notes |
| --- | --- | --- |
| `weft-server-…-x86_64-unknown-linux-gnu.tar.gz` | hub and daemon, Linux x86_64 | needs glibc 2.35 or newer (Ubuntu 22.04) |
| `weft-server-…-aarch64-apple-darwin.tar.gz` | hub and daemon, macOS on Apple Silicon | if macOS refuses to start them, run `xattr -c weft-hub weftd` |
| `weft-server-…-x86_64-pc-windows-msvc.zip` | hub and daemon, Windows x86_64 | |
| `Weft_…-setup.exe` | app, Windows | not signed: SmartScreen asks once, "More info" → "Run anyway" |
| `Weft_….dmg` | app, macOS on Apple Silicon | not notarized: after installing, run `xattr -cr /Applications/Weft.app` once |
| `Weft-…-android-arm64.apk` | app, Android (arm64) | allow the browser or file manager to install apps when it asks |
| `Weft_….app.tar.gz`, `latest.json` | what an installed app updates itself from | not for installing by hand |

1. **Relay.** Once, deploy `relay/` to your own Cloudflare account. The free
   plan is enough for one person.

   ```
   cd relay && npm ci
   npx wrangler login
   npx wrangler deploy --domain relay.example.com
   ```

   `--domain` serves the relay from a domain you keep on Cloudflare.
   Without it, `wrangler deploy` prints an address of the form
   `weft-relay.<your account>.workers.dev`, which some networks do not
   reach. Either one is the relay address in the steps below.

2. **Hub.** On the machine that stays on:

   ```
   weft-hub --relay <relay address>
   weft-hub token
   ```

   The hub remembers the relay, so later runs are just `weft-hub`.
   `weft-hub token` prints the token that daemons join with.

3. **Daemon.** On every machine that should run agents:

   ```
   weftd --relay <relay address> --token <token>
   ```

   The daemon offers the CLIs it finds on `PATH` (`claude`, `codex`, `agy`).
   It remembers the relay and the token, so later runs are just `weftd`.
   For the next machine, a paired app has the command ready: Settings →
   "添加机器" (add a machine) shows it with the relay filled in and copies
   it with the token.

4. **App.** On the hub's machine:

   ```
   weft-hub pair
   ```

   It prints a pairing code, as text and as a QR code. Scan it with the
   phone app, or paste it into the app. The code says where the relay is
   and which hub to ask for there, and lets one device in, once, within ten
   minutes. A paired device makes the code for the next one: Settings →
   "添加设备" (add a device).

5. **Provider.** In settings, enter the address and key of your model
   provider. Every CLI is pointed at it, and the hub reads its model list
   (`GET /v1/models`) for the model field of a bot. A bot's own environment
   variables override the provider.

6. **Bot and session.** Create a bot (machine, CLI, working directory, model,
   permission mode), then start a session under it. The ⋯ menu of a bot
   starts one in another directory or in a new worktree. A new bot gets
   one of 16 avatars, the least used one; you can pick another.

7. **Notifications.** The app asks for leave to show them at the first
   message you send; settings has the same switch. For a phone, also set a
   push address there (see [Across devices](#across-devices)).

`weft-hub --help` and `weftd --help` list the remaining options (data
directory, the name a machine is shown by, the local listen address).

### Keeping them running

Both are plain foreground programs; any supervisor will do. With systemd,
as user units in `~/.config/systemd/user/`:

```ini
# weft-hub.service
[Unit]
Description=Weft hub

[Service]
ExecStart=%h/.local/bin/weft-hub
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
ExecStart=%h/.local/bin/weftd
Restart=on-failure

[Install]
WantedBy=default.target
```

```
systemctl --user enable --now weft-hub weftd
loginctl enable-linger "$USER"     # keep them running while you are logged out
```

The daemon looks for the CLIs on its `PATH` when it starts, and the CLIs it
runs inherit its environment. A service does not get the `PATH` of your
shell, which is why the unit sets it. Run `weft-hub --relay …` and
`weftd --relay … --token …` once by hand before enabling the units, so the
relay and the token are remembered. Where the way to the relay is a proxy,
both units also need `Environment=HTTPS_PROXY=http://host:port` (see
[Network and security](#network-and-security)).

### Updating

When a device connects, the hub asks GitHub which release is the newest, at
most once an hour, and tells the apps. If the app, the hub or a machine is
older, the settings button carries a dot and settings says what to do:

- **Windows and macOS app**: "更新并重启" (update and restart) downloads the
  new version, checks its signature, installs it and starts the app again.
  The download uses the system's proxy settings.
- **Android app**: "下载安装包" (download the package) opens the new APK in
  the browser. The system installs it over the old app; the pairing and
  the settings stay.
- **Hub and daemon**: on their machine, run `weft-hub update`, or
  `weftd update` where only the daemon is installed. It replaces the Weft
  programs in its own directory with those of the newest release, after
  checking that the new ones start on this machine, and then they need a
  restart: `systemctl --user restart weft-hub weftd`.

Nothing replaces itself unasked: a restart of the daemon ends the turn that
is running, and the app would close under your hands. The hub's question
and the `update` command go through `HTTPS_PROXY` like the way to the
relay. A hub that cannot reach GitHub says nothing about releases.

### Permission modes

| Mode | Claude Code | Codex | Antigravity |
| --- | --- | --- | --- |
| Ask | asks before edits and commands | asks before anything untrusted, writes limited to the workspace | asks |
| Auto edit | edits allowed, the rest asks | asks on request, writes limited to the workspace | edits allowed |
| Full | never asks | never asks, no sandbox | never asks |

New bots default to Full, so a session does not stall on a prompt nobody
sees.

## Network and security

The hub and the daemons listen on this machine only (`127.0.0.1`, ports
7717 and 7718). Every connection is a tunnel through the relay, encrypted
from end to end (Noise `NNpsk0` with X25519, ChaCha20-Poly1305 and
SHA-256). The key comes from the token or, while a device pairs, from the
secret in its pairing code, and the handshake names the node it is meant
for. A tunnel opened without the key, or led to another node, is refused.

The relay holds no key and stores nothing. It sees the IP addresses that
connect, the name of the room (derived from the token), the names of the
nodes in it, and when and how much they send. Whoever runs it can cut
connections; they can read and forge nothing.

The hub and the daemon go to the relay straight, or through an HTTP proxy
when their environment names one: `HTTPS_PROXY=http://host:port`.
`ALL_PROXY` counts as well, and `NO_PROXY` lists the hosts to reach
straight. The proxy is asked for a tunnel to the relay, so it sees the
relay's address and what the relay would see, and no more. A SOCKS proxy
is not supported. The CLIs that the daemon starts inherit these variables:
name in `NO_PROXY` what they should reach straight.

Only a holder of the token can listen in a room: the relay asks for a key
derived from the token and checks it against the room's name. A pairing
code carries the room's name, not that key, so someone who has seen a code
cannot take the hub's or a machine's place.

What an outsider can do is use the relay up. Anyone who knows its address
can open connections to it, and each one counts against the Cloudflare
plan's daily allowance; when the free plan's is spent, the relay refuses
connections until the next day (UTC). A node keeps at most 32 callers that
have not shown the key and drops the oldest for a newer one, so such a
flood does not lock you out of a relay that still answers. If it happens,
a rate limiting rule on the domain in Cloudflare is the remedy.

There is one token for everything, and no way to take it back from one
device. If a device is lost, run `weft-hub token --new` and restart the
hub: whatever holds the old token is shut out. Then join every daemon again
(`weftd --token <new token>`) and pair every device again.

On a machine other people log into, the local ports are open to them, and
so is anything else on `127.0.0.1`. The token still guards both.

A pairing code hands the token to the device that redeems it. Until it is
used or runs out, keep the code and its QR code to yourself.

The token is stored unencrypted in the app's local storage and in the
daemon's `daemon.json` (readable by its owner only). The hub's database holds
the provider key and the push address.

A notice carries the session's title, which is the start of its first
message, and the bot's name. With a push address set, that much leaves your
network for the push service. Nothing else of a session does.

## Limits

- Everything depends on the relay. While Cloudflare or the way to it is
  down, nothing connects, even between two parts on one machine. Sessions
  keep running on their machines and show again when the connection is
  back.
- Every frame takes the way through the nearest Cloudflare location, also
  between a hub and a daemon on the same machine.
- A deployed relay has been run with the hub and a daemon on Linux and the
  client in a browser. How much it adds to each message has not been
  measured, and the Windows, macOS and Android apps through it are
  untested.
- The app does not use the system's proxy settings to reach the relay.
  Its device needs a route to the relay, or a proxy that takes all of the
  device's traffic (a VPN, or TUN mode).
- The desktop app's own update has not been run on a real Windows or macOS
  machine yet, and neither has `update` on those systems; on Linux it was
  run against a stand-in release server. The Android app cannot install a
  release by itself.
- A daemon restart ends the turn that was running. The session itself
  survives: its items are stored, and the next prompt resumes the CLI's own
  session.
- Antigravity (ACP) has no questions, no side questions, no forks and no
  going back, and is not told how to hand over files.
- A session cannot be forked in the middle of a turn, or while its machine
  is offline. A fork of a session whose turns all ran on an earlier version
  copies the CLI's conversation as it stands when the fork gets its first
  message.
- Going back does not undo what the agent did to files. A session cannot go
  back in the middle of a turn, nor to before a message sent on an earlier
  version, which kept no record of where the conversation stood.
- Only the phone app scans a QR code; a desktop takes the code as text.
- Panes share the width equally and cannot be resized. A phone shows one,
  and no ticks at the side.
- You cannot attach images or files to a message yet.
- Deleting a session while its machine's daemon is not running leaves the
  session's worktree on disk.
- A file larger than 8 MiB is not transferred to the client.
- The Android app keeps no connection once the system freezes it, so on a
  phone the push address is what tells you about a session. Only ntfy's
  format is supported.
- A notification on Windows and macOS does not open its session when
  clicked, and stays after the session was read on another device.
- The hub and the daemon have only been run on Linux so far. Their macOS
  and Windows builds, and the daemon's handling of the CLIs there, are
  untested.
- The macOS app is not notarized and the Windows installer is not signed
  (see [Getting started](#getting-started)). There is no build for Intel
  Macs.
- Without a signing key in the repository secrets, each Android release is
  signed with a new key and cannot update an installed app (see
  [AGENTS.md](AGENTS.md), Releases).
- Light theme only, and the interface text is Chinese.

## Building from source

Needs stable Rust and Node 22 or newer.

```
cargo build --release              # weft-hub and weftd in target/release
cd app && npm ci
npm run dev                        # the client in a browser, for development
npx tauri build                    # the desktop app for this platform
cd ../relay && npm ci
npx wrangler dev                   # the relay on this machine, for development
```

The Tauri shell needs the platform's WebView libraries
([prerequisites](https://tauri.app/start/prerequisites/)); `cargo build` in the
repository root skips it.

## Layout

```
crates/proto     wire types and protocol constants; generates app/src/proto
crates/common    what the two binaries share: startup, the tunnels through
                 the relay, the listener they end at, releases, database
crates/hub       weft-hub: its state, store and the server its peers reach
crates/daemon    weftd: sessions, store, client server, workspace queries,
                 CLI adapters
app/src          the SolidJS client: lib (no state), state (the stores),
                 views, styles (a file per screen)
app/src-tauri    the Tauri 2 shell
relay            the relay, a Cloudflare Worker
docs/agent-setup.md  the setup steps, written for an agent
docs/design      the architecture diagram and its source, logo
docs/screenshots the pictures in this README
```

## UI style

The UI follows the knowledge-base site theme: white ground, near-black ink
text, 2 px ink outlines, square corners, an OKLCH pastel palette, and a
CJK-first sans. A hard offset shadow marks only what can be pressed; pressable
things lift on hover and sink when pressed. Motion is disabled under
`prefers-reduced-motion`.

Code, commands, paths, branches and model ids are set in
[JetBrains Mono](https://www.jetbrains.com/lp/mono/) (OFL-1.1), which ships
with the app so they look the same on every device, without ligatures. A
bot's avatar is one of 16 pattern tiles in the palette's colours.

## License

[Apache-2.0](LICENSE).

## Scope

Personal use by one person. No accounts or login. Performance and ease of use
come first; [AGENTS.md](AGENTS.md) lists the rules that follow from them, and
how versions and releases work.
