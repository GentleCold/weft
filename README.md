# Weft

<img src="docs/design/logo.svg" width="96" alt="Weft logo">

**Switch devices, not sessions.**

English | [简体中文](README.zh-CN.md)

A personal workbench for coding agents. Agents (Claude Code, Codex, Antigravity) run on
one or more machines; Windows, macOS and Android clients drive them, and every
client shows the same bots, sessions and status.

The name: on a loom the warp threads stay fixed and the weft travels across
them. Here the machines and agents stay put, and you move across them from any
device.

## Components

| Part | Runs on | Built with | Role |
| --- | --- | --- | --- |
| Hub (`weft-hub`) | one always-on machine | Rust: tokio, axum, SQLite | Source of truth for machines, bots, sessions, status and the provider. Sends each client a snapshot, then changes. |
| Daemon (`weftd`) | every machine that runs agents | Rust: tokio, axum, SQLite | Starts the agent CLIs in their structured mode, turns what they do into session items, stores the items and serves them to clients. |
| App | Windows, macOS, Android | Tauri 2 shell, SolidJS client | Shows a session as messages, thoughts, tool cards, diffs, plans and permission prompts, live. |

A bot is a machine plus a CLI plus a working directory and launch options
(model, permission mode, environment). A bot can have any number of sessions.

The hub carries the control plane only. Session content travels between the
client and the daemon that owns the session. Every item has a position and a
version, so a client that reconnects asks for what changed after the last
version it holds.

See [docs/design/architecture.png](docs/design/architecture.png) for the
diagram (source: `docs/design/architecture.html`). The relay in the diagram is
planned for 0.2.

## Getting started

Download the server binaries and the app from the
[releases](../../releases), or build them from source (below).

1. **Hub.** On the machine that stays on:

   ```
   weft-hub
   weft-hub token
   ```

   The hub listens on port 7717. `weft-hub token` prints the token that
   daemons and clients join with.

2. **Daemon.** On every machine that should run agents:

   ```
   weftd --hub <hub host> --token <token>
   ```

   The daemon listens on port 7718 and offers the CLIs it finds on `PATH`
   (`claude`, `codex`, `agy`). It remembers the hub and the token, so later
   runs are just `weftd`.

3. **App.** Open it, enter the hub address and the token.

4. **Provider.** In settings, enter the address and key of your model
   provider. Every CLI is pointed at it, and the hub reads its model list
   (`GET /v1/models`) for the model field of a bot. A bot's own environment
   variables override the provider.

5. **Bot and session.** Create a bot (machine, CLI, working directory, model,
   permission mode), then start a session under it.

`weft-hub --help` and `weftd --help` list the remaining options (listen
address, data directory, the name and address a machine is shown and reached
by).

### Permission modes

| Mode | Claude Code | Codex | Antigravity |
| --- | --- | --- | --- |
| Ask | asks before edits and commands | asks before anything untrusted, writes limited to the workspace | asks |
| Auto edit | edits allowed, the rest asks | asks on request, writes limited to the workspace | edits allowed |
| Full | never asks | never asks, no sandbox | never asks |

## Network and security in 0.1.0

Connections are plain `ws://`, guarded by the one shared token. Run Weft only
inside a network you trust, such as a Tailscale tailnet or a home LAN. Do not
expose ports 7717 and 7718 to the internet.

The token is stored unencrypted in the app's local storage and in the
daemon's `daemon.json` (readable by its owner only). The hub's database holds
the provider key. The relay and end-to-end encryption are planned for 0.2.

## Limits of 0.1.0

- A daemon restart ends the turn that was running. The session itself
  survives: its items are stored, and the next prompt resumes the CLI's own
  session.
- Claude Code's question tool (`AskUserQuestion`) is turned off; the app has
  no form for it yet.
- Images in agent output are not shown.
- The macOS app is not notarized. After installing, run
  `xattr -cr /Applications/Weft.app` once.
- Without a signing key in the repository secrets, each Android release is
  signed with a new key and cannot update an installed app (see
  [AGENTS.md](AGENTS.md), Releases).
- Light theme only.

## Building from source

Needs stable Rust and Node 22 or newer.

```
cargo build --release              # weft-hub and weftd in target/release
cd app && npm ci
npm run dev                        # the client in a browser, for development
npx tauri build                    # the desktop app for this platform
```

The Tauri shell needs the platform's WebView libraries
([prerequisites](https://tauri.app/start/prerequisites/)); `cargo build` in the
repository root skips it.

## Layout

```
crates/proto     wire types and protocol constants; generates app/src/proto
crates/common    what the two binaries share: startup, handshake, database
crates/hub       weft-hub
crates/daemon    weftd: sessions, store, client server, CLI adapters
app/src          the SolidJS client
app/src-tauri    the Tauri 2 shell
docs/design      design notes, diagram, logo
```

## UI style

The UI follows the knowledge-base site theme: white ground, near-black ink
text, 2 px ink outlines, square corners, an OKLCH pastel palette, and a
CJK-first sans. A hard offset shadow marks only what can be pressed; pressable
things lift on hover and sink when pressed. Motion is disabled under
`prefers-reduced-motion`.

## License

[Apache-2.0](LICENSE).

## Scope

Personal use by one person. No accounts or login. Performance and ease of use
come first; [AGENTS.md](AGENTS.md) lists the rules that follow from them, and
how versions and releases work.
