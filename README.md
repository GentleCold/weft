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
[Across networks](#across-networks) ·
[Limits](#limits) ·
[Building](#building-from-source)

</div>

![A session: a diagram, an image from the agent's machine, a formula, the files the turn changed, and the workspace panel on its Git tab](docs/screenshots/session.png)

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

![Architecture: the app talks to the hub for state and to each daemon for session content, directly or through the relay](docs/design/architecture.png)

| Part | Runs on | Built with | Role |
| --- | --- | --- | --- |
| Hub (`weft-hub`) | one always-on machine | Rust: tokio, axum, SQLite | Source of truth for machines, bots, sessions, status and the provider. Sends each client a snapshot, then changes, and decides which device is told about a session. |
| Daemon (`weftd`) | every machine that runs agents | Rust: tokio, axum, SQLite | Starts the agent CLIs in their structured mode, turns what they do into session items, stores the items and serves them to clients. |
| App | Windows, macOS, Android | Tauri 2 shell, SolidJS client | Shows a session as messages, steps (thoughts and tool calls), diffs, plans, questions and permission prompts, live. |
| Relay (`relay/`), optional | your Cloudflare account | TypeScript: a Worker with one Durable Object | Joins two sides that cannot reach each other directly and passes what they send, which it cannot read. |

A bot is a machine plus a CLI plus a default directory and launch options
(model, permission mode, environment). A bot can have any number of sessions.

The hub carries the control plane only. Session content travels between the
client and the daemon that owns the session. Every item has a position and a
version, so a client that reconnects asks for what changed after the last
version it holds.

A connection goes straight to an address when one answers. When none does
and the hub has a relay, the two sides meet there instead (see
[Across networks](#across-networks)); nothing else changes.

The diagram is a capture of `docs/design/architecture.html`.

## Getting started

Download from the [releases](../../releases), or build from source (below).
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

1. **Hub.** On the machine that stays on:

   ```
   weft-hub
   weft-hub token
   ```

   The hub listens on port 7717. `weft-hub token` prints the token that
   daemons join with.

2. **Daemon.** On every machine that should run agents:

   ```
   weftd --hub <hub host> --token <token>
   ```

   The daemon listens on port 7718 and offers the CLIs it finds on `PATH`
   (`claude`, `codex`, `agy`). It remembers the hub and the token, so later
   runs are just `weftd`. For the next machine, a paired app has the command
   ready: Settings → "添加机器" (add a machine) shows it with the hub's
   address filled in and copies it with the token.

3. **App.** On the hub's machine:

   ```
   weft-hub pair
   ```

   It prints a pairing code, as text and as a QR code. Open the app and
   type the code, or scan it with the phone app. The code says where the
   hub is and lets one device in, once, within ten minutes. `weft-hub pair`
   picks the address this machine is reached at on its network and says
   which one it took, along with the others the machine has; when devices
   know it by another one (a Tailscale name, say), pass
   `--address <host[:port]>`. If the hub listens on another port, give
   `--listen` to `weft-hub pair` as well. A paired device makes the code
   for the next one: Settings → "添加设备" (add a device).

4. **Provider.** In settings, enter the address and key of your model
   provider. Every CLI is pointed at it, and the hub reads its model list
   (`GET /v1/models`) for the model field of a bot. A bot's own environment
   variables override the provider.

5. **Bot and session.** Create a bot (machine, CLI, working directory, model,
   permission mode), then start a session under it. The ⋯ menu of a bot
   starts one in another directory or in a new worktree. A new bot gets
   one of 16 avatars, the least used one; you can pick another.

6. **Notifications.** The app asks for leave to show them at the first
   message you send; settings has the same switch. For a phone, also set a
   push address there (see [Across devices](#across-devices)).

`weft-hub --help` and `weftd --help` list the remaining options (listen
address, data directory, the name and address a machine is shown and reached
by).

### Across networks

So far every device has to reach the hub and every machine at an address,
which means one LAN or one tailnet. With a relay they need not. The relay is
a small Cloudflare Worker, in `relay/`, that the hub and every daemon keep a
connection to. A device or a machine that gets no answer at an address meets
the other side there. What passes through is encrypted from end to end with
a key the relay never holds. A direct connection is still tried first, and
used when it answers.

1. **Deploy the relay**, once, to your own Cloudflare account. The free plan
   is enough for one person.

   ```
   cd relay && npm ci
   npx wrangler login
   npx wrangler deploy
   ```

   `wrangler deploy` prints the relay's address,
   `weft-relay.<your account>.workers.dev`. To serve it from a domain you
   keep on Cloudflare, add
   `"routes": [{ "pattern": "relay.example.com", "custom_domain": true }]`
   to `relay/wrangler.jsonc` before deploying.

2. **Tell the hub.** Start it as `weft-hub --relay <relay address>` (in a
   unit, on the `ExecStart` line). The hub remembers the relay; `--relay ""`
   forgets it.

3. **Machines.** A daemon that reaches the hub directly hears of the relay
   from it and needs nothing. A machine that cannot reach the hub joins
   through the relay:

   ```
   weftd --relay <relay address> --token <token>
   ```

   The command under Settings → "添加机器" carries the relay as well.

4. **Devices.** Pair as before. A code made by a hub with a relay also says
   where the relay is, so it is about four times as long: scan it, or paste
   it. A device paired earlier hears of the relay the next time it reaches
   the hub directly.

Settings marks the hub, and each machine, that the device reaches through
the relay with "经中转" (relayed).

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
shell, which is why the unit sets it. Run `weftd --hub … --token …` once by
hand before enabling the unit, so the hub and the token are remembered.

### Permission modes

| Mode | Claude Code | Codex | Antigravity |
| --- | --- | --- | --- |
| Ask | asks before edits and commands | asks before anything untrusted, writes limited to the workspace | asks |
| Auto edit | edits allowed, the rest asks | asks on request, writes limited to the workspace | edits allowed |
| Full | never asks | never asks, no sandbox | never asks |

New bots default to Full, so a session does not stall on a prompt nobody
sees.

## Network and security

A direct connection is plain `ws://`, guarded by the one shared token. Keep
ports 7717 and 7718 inside a network you trust, such as a Tailscale tailnet
or a home LAN, and do not expose them to the internet. Reaching across
networks is what the relay is for.

A connection through the relay is encrypted from end to end (Noise
`NNpsk0` with X25519, ChaCha20-Poly1305 and SHA-256). The key comes from the
token or, while a device pairs, from the secret in its pairing code. The
hub and the daemons refuse a tunnel opened without one of them. The relay
holds neither and stores nothing. It does see the IP addresses that
connect, the name of the room (derived from the token), the names of the
nodes in it, and when and how much they send.

The room's name is no secret to anyone who has seen a pairing code of a hub
with a relay: the code carries it. With the name alone they can stand in
the hub's or a machine's place in the room, which keeps others from
reaching it through the relay until it takes the place back. They can read
and forge nothing.

A pairing code hands the token to the device that redeems it. Until it is
used or runs out, keep the code and its QR code to yourself.

The token is stored unencrypted in the app's local storage and in the
daemon's `daemon.json` (readable by its owner only). The hub's database holds
the provider key and the push address.

A notice carries the session's title, which is the start of its first
message, and the bot's name. With a push address set, that much leaves your
network for the push service. Nothing else of a session does.

## Limits

- The relay has only been run on this side of a deployment: with
  `wrangler dev`, the hub and daemons on Linux, and the client in a
  browser. A deployed relay, how much slower a session is through one, and
  the Windows, macOS and Android apps on that route are untested.
- A connection that went through the relay stays there until it breaks,
  even after a direct one has become possible.
- Some networks do not reach `workers.dev` addresses. There, serve the
  relay from a domain of your own.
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
crates/common    what the two binaries share: startup, handshake, database
crates/hub       weft-hub
crates/daemon    weftd: sessions, store, client server, workspace queries,
                 CLI adapters
app/src          the SolidJS client
app/src-tauri    the Tauri 2 shell
relay            the relay, a Cloudflare Worker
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
