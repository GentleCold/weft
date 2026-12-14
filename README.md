<div align="center">

<img src="docs/design/logo.svg" width="112" alt="Weft logo">

# Weft

**Switch devices, not sessions.**

A personal workbench for coding agents: Claude Code, Codex and Antigravity,
driven from Windows, macOS, Android and iOS (self-signed installation).

English | [简体中文](README.zh-CN.md)

![Platforms: Windows, macOS, Android](https://img.shields.io/badge/platforms-Windows%20%7C%20macOS%20%7C%20Android-88d0f5?style=flat-square&labelColor=1c1c1c)
![Built with Rust, Tauri 2 and SolidJS](https://img.shields.io/badge/built%20with-Rust%20%C2%B7%20Tauri%202%20%C2%B7%20SolidJS-fabfe0?style=flat-square&labelColor=1c1c1c)
![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-fdedae?style=flat-square&labelColor=1c1c1c)

[What it does](#what-it-does) ·
[How it fits together](#how-it-fits-together) ·
[Quick start](#quick-start) ·
[Documentation](#documentation)

</div>

![A session: a diagram, an image from the agent's machine, a formula, the files the turn changed, and the workspace panel with the session's changes](docs/screenshots/session.png)

Agents run on one or more machines. Every client shows the same bots,
sessions and status, so you can start a task at your desk and pick it up on
your phone.

The name: on a loom the warp threads stay fixed and the weft travels across
them. Here the machines and agents stay put, and you move across them from any
device.

## What it does

<p align="center">
  <img src="docs/screenshots/question.png" width="41%" alt="The agent asks, in a session with a worktree of its own; a queued message waits above the message box">
  <img src="docs/screenshots/diff.png" width="41%" alt="The diff of a file the turn changed, open beside the session">
  <img src="docs/screenshots/phone.png" width="11.8%" alt="The same session on a phone">
</p>

In a session:

- Send messages while the agent works: they queue, and one can be withdrawn
  or sent at once.
- Answer the agent's questions and permission requests in a form.
- Ask a side question with `/btw` without interrupting the turn.
- Fork a session, or take it back to before one of your messages.
- Put sessions side by side in panes.
- Read Markdown, highlighted code, math and Mermaid diagrams; every edit is
  a diff, and every turn lists the files it changed.
- See the images and files the agent refers to on its machine, and send
  it pictures and files with a message.
- Group bots by project, a directory on a machine. Pin and archive
  sessions, or give one a git worktree of its own.
- Look into the workspace: changed files, the directory tree, git status
  and commits, the CLI's skills, plugins and commands, and the instruction
  and memory files it reads.
- Open a terminal on the session's machine, in its directory: the shell
  runs on there and is the same on every device.
- Watch a sub-agent of Claude Code work, inside the call that started it.
- Search what was said in every session, and the code of a project; a
  result opens at its message or its line.
- Go on with a conversation begun in a terminal: a bot opens the sessions
  its CLI keeps by itself.

Across devices:

- Bots, sessions, status, unread marks, the queue and the half-typed
  message are the same everywhere.
- A session counts as read only once someone has looked at it.
- The device you are at notifies you, and all of them when you are at
  none; a push address reaches a phone whose system froze the app.
- A slow or broken link stays out of the way: a device shows what it kept
  of the lists and of the sessions opened on it before anything answers, a
  message sent while a machine is out of reach goes out when it is back,
  and a session of thousands of items opens like a short one.

[docs/guide.md](docs/guide.md) says how each of these behaves.

## How it fits together

![Architecture: the app talks to the hub for state and to each daemon for session content, each through the relay](docs/design/architecture.png)

| Part | Runs on | Built with | Role |
| --- | --- | --- | --- |
| Hub (`weft-hub`) | one always-on machine | Rust: tokio, axum, SQLite | Source of truth for machines, bots, sessions, status and the provider. Sends each client a snapshot, then changes, and decides which device is told about a session. |
| Daemon (`weftd`) | every machine that runs agents | Rust: tokio, axum, SQLite | Starts the agent CLIs in their structured mode, turns what they do into session items, stores the items and serves them to clients. |
| App | Windows, macOS, Android, iOS | Tauri 2 shell, SolidJS client | Shows a session as messages, steps (thoughts and tool calls), diffs, plans, questions and permission prompts, live. |
| Relay (`relay/`) | your Cloudflare account | TypeScript: a Worker with one Durable Object | Where the app, the hub and the daemons meet. Joins two connections and passes what they send, which it cannot read. |

A project is a directory on a machine. A bot is a CLI plus launch options
(model, permission mode, environment) in a project; a project can have
several bots, and a bot any number of sessions.

The hub carries the control plane only. Session content travels between the
client and the daemon that owns the session. Every item has a position and a
version, so a client that reconnects asks for what changed after the last
version it holds.

No part listens on the network. The hub and every daemon keep a connection
to the relay, and whoever wants one of them meets it there: an app, or a
daemon that reports to the hub. Devices and machines can be on any network
that reaches the relay, and there is no port to open. What passes through
is encrypted from end to end with a key the relay never holds.

## Quick start

You need a Cloudflare account (the free plan is enough), a machine that
stays on for the hub, and the files of a [release](../../releases).

```
# once: the relay, on your own Cloudflare account
cd relay && npm ci
npx wrangler login
npx wrangler deploy --domain relay.example.com

# on the machine that stays on
weft-hub --relay relay.example.com
weft-hub token                      # prints the token for the daemons

# on every machine that runs agents (claude, codex or agy on its PATH)
weftd --relay relay.example.com --token <token>

# for each device: a pairing code to scan or to paste into the app
weft-hub pair
```

In the app, enter your model provider in settings, create a bot and start a
session.

[docs/setup.md](docs/setup.md) has every step with a check after it: which
file to download, running the programs as services, proxies, keeping
strangers off the relay, updating, and what the error messages mean. It is
written so that you can hand it to an agent and have it do the setup.

## Documentation

| Page | What it covers |
| --- | --- |
| [Guide](docs/guide.md) | what a session can do, how devices stay in step, permission modes |
| [Setup](docs/setup.md) | installing, pairing, services, updating, troubleshooting |
| [Network and security](docs/security.md) | what is encrypted, what the relay sees, what an outsider can do |
| [Limits](docs/limits.md) | what does not work yet and what has not been tested |
| [Development](docs/development.md) | building from source, the layout of the code, the UI style |
| [AGENTS.md](AGENTS.md) | the rules the design follows, versions and releases |

## Scope

Personal use by one person. No accounts or login. Performance and ease of
use come first.

## License

[Apache-2.0](LICENSE).
