<div align="center">

<img src="docs/design/logo.svg" width="112" alt="Weft logo">

# Weft

**Switch devices, not sessions.**

A personal workbench for coding agents: Claude Code, Codex and Antigravity,
driven from Windows, macOS, Android and iOS (self-signed installation).

English | [简体中文](README.zh-CN.md)

![Platforms: Windows, macOS, Android, iOS](https://img.shields.io/badge/platforms-Windows%20%7C%20macOS%20%7C%20Android%20%7C%20iOS-88d0f5?style=flat-square&labelColor=1c1c1c)
![Built with Rust, Tauri 2 and SolidJS](https://img.shields.io/badge/built%20with-Rust%20%C2%B7%20Tauri%202%20%C2%B7%20SolidJS-fabfe0?style=flat-square&labelColor=1c1c1c)
![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-fdedae?style=flat-square&labelColor=1c1c1c)

[What it does](#what-it-does) ·
[How it fits together](#how-it-fits-together) ·
[Quick start](#quick-start) ·
[Documentation](#documentation)

</div>

![A session: a diagram, an image from the agent's machine, a formula, the files the turn changed, and the workspace panel](docs/screenshots/session.png)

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
- Preview Markdown, math, diagrams, PDF, Word documents, presentations,
  spreadsheets and static HTML. Browse tracked changes in Git. Edits to
  untracked files appear in the steps that made them and in a turn summary.
- Copy a project to another machine with its Weft sessions, attachments
  and available native agent histories.
- See the images and files the agent refers to on its machine, and send
  it pictures and files with a message.
- Choose a bot by agent and model on each machine. Start a session in
  any directory there. Enter a branch name for a separate Git worktree.
  Each session keeps its own effort. The next session starts at the last
  level chosen for its bot.
- Look into the workspace: changed files, the directory tree, git status
  and commits, the CLI's skills, plugins and commands, and the instruction
  and memory files it reads.
- Open or rejoin a terminal on any machine, even without a session: it
  runs on there and is the same on every device.
- Follow nested agent activity from Claude Code and Codex.
- Search what was said in every session, and the code of a project; a
  result opens at its message or its line.
- Go on with a conversation begun in a terminal: a bot opens the sessions
  its CLI keeps by itself.

Across devices:

- Bots, sessions, status, unread marks, the queue and the half-typed
  message are the same everywhere.
- A session counts as read only once someone has looked at it.
- The device you are at notifies you, and all of them when you are at
  none. A local Hub can also forward notices to a push address.
- Read cached messages while the app syncs new ones. Long sessions open
  with their latest messages while earlier history loads in the background.
  Messages queued offline go out when the machine reconnects.

[docs/guide.md](docs/guide.md) says how each of these behaves.

## How it fits together

![Cloud architecture with a TLS connection to the Hub and encrypted tunnels to each daemon](docs/design/architecture.png)

| Part | Runs on | Built with | Role |
| --- | --- | --- | --- |
| Hub | Cloudflare Worker or local `weft-hub` | TypeScript Durable Object or Rust and SQLite | Manages the machine, project, bot and session index. The cloud Hub encrypts stored records and issues independent credentials to each device. |
| Daemon (`weftd`) | every machine that runs agents | Rust: tokio, axum, SQLite | Starts the agent CLIs in their structured mode, turns what they do into session items, stores the items and serves them to clients. |
| App | Windows, macOS, Android, iOS | Tauri 2 shell, SolidJS client | Shows a session as messages, steps (thoughts and tool calls), diffs, plans, questions and permission prompts, live. |
| Relay (`relay/`) | your Cloudflare account | TypeScript: a Worker with one Durable Object | Pairs sockets for each room and forwards encrypted session traffic. |

Projects and bots belong to a machine independently. Saving a new project
creates missing directories. Each bot runs one CLI with its model and
authentication settings. A session selects a project and a bot.

The hub carries the control plane only. Session content travels between the
client and the daemon that owns the session. Every item has a position and a
version, so a client that reconnects asks for what changed after the last
version it holds.

Each machine connects out to the relay. The client talks to the cloud Hub
over TLS and to the daemon over an end-to-end encrypted tunnel. Generated
titles, messages, uploads and provider credentials stay off the cloud index.

## Quick start

Use the [Cloud Hub instructions](docs/setup.md#cloud-hub) to prepare a
private SMTP file, choose the verification address and install a
[release](../../releases). From the matching source tree run

```sh
cd relay && npm ci
npx wrangler login
npm run hub -- check my-weft /private/mail.json
npm run hub -- init my-weft /private/mail.json
```

Enter the Worker domain and first invitation in the app. Confirm the email
code, copy the machine join command in Settings and run it there. After
verification, start `weftd`. For an existing local Hub, see
[setup and migration](docs/setup.md#back-up-and-recover-a-space).

In the app, add a project and a bot. Select a CLI account or a provider
on that machine and choose a model. Start a session from the project.

[docs/setup.md](docs/setup.md) has every step with a check after it: which
file to download, running the programs as services, proxies, keeping
strangers off the relay, updating, and what the error messages mean. It is
written so that you can hand it to an agent and have it do the setup.

## Documentation

| Page | What it covers |
| --- | --- |
| [Guide](docs/guide.md) | what a session can do, how devices stay in step, access |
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
