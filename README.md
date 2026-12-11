# Weft

<img src="docs/design/logo.svg" width="96" alt="Weft logo">

**Switch devices, not sessions.**

A personal workbench for coding agents. Agents (Claude Code, Codex, agy) run on
one or more machines; Windows, macOS and Android clients drive them, and every
client shows the same bots, sessions and status.

The name: on a loom the warp threads stay fixed and the weft travels across
them. Here the machines and agents stay put, and you move across them from any
device.

## Components

| Part | Runs on | Language | Role |
| --- | --- | --- | --- |
| Hub | one always-on machine | Rust (tokio, axum, SQLite) | Source of truth for machines, bots, sessions and status. Append-only event log; clients subscribe from a cursor. |
| Daemon (`weftd`) | every machine that runs agents | Rust (tokio, SQLite) | One runner per bot, one process per session. Starts the CLI in its structured mode and turns its output into numbered session events. |
| Relay | Cloudflare Worker + Durable Object | TypeScript | Forwards end-to-end encrypted frames between nodes. Skipped when a direct path exists. |
| App | Windows, macOS, Android | Tauri 2: Rust core + SolidJS UI | Rust core handles connection, encryption and cache. The UI renders a session as messages, tool cards, diffs and prompts. |

A bot is a machine plus a CLI plus a default directory and launch options. A
bot can have any number of sessions.

See [docs/design/architecture.png](docs/design/architecture.png) for the
diagram (source: `docs/design/architecture.html`).

## Scope for now

Personal use by one person. No accounts or login: each CLI talks to the API
endpoint already configured for it. Hosted hub, signing, auto-update and other
product concerns are deferred. Light theme only for now.

Performance and ease of use come first. [AGENTS.md](AGENTS.md) lists the rules
that follow from them.

## UI style

The UI follows the knowledge-base site theme: white ground, near-black ink
text, 2 px ink outlines, square corners, an OKLCH pastel palette, and a
CJK-first sans. A hard offset shadow marks only what can be pressed; pressable
things lift on hover and sink when pressed. Motion is disabled under
`prefers-reduced-motion`.

## Planned layout

```
crates/proto     wire types shared by hub, daemon and app
crates/hub       the hub
crates/daemon    weftd: runners, session processes, CLI adapters
app/             Tauri 2 shell and SolidJS UI
relay/           Cloudflare Worker
docs/design/     design notes and diagrams
```

## Status

Design stage, no code yet. First step: a minimal adapter per CLI
(`claude` stream-json, `codex app-server`, `agy acp`) to settle the session
event schema.
