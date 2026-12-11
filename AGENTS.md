# AGENTS.md

Guidelines for AI coding agents working in this repository.

## Project

Weft is a personal workbench for coding agents. Agents run on one or more
machines; Windows, macOS and Android clients drive them and show the same
bots, sessions and status. See [README.md](README.md) for the components and
[docs/design/](docs/design/) for the architecture diagram.

- Default branch: `master`.
- Status: design stage. The planned directory layout is in the README.

## First principles

Every design and code decision is judged by two things: how fast it feels and
how easy it is to use. Ease of use decides what to build. Performance decides
how to build it.

### Performance

Performance means what the user feels, not a benchmark score.

1. **Respond locally first.** A tap or keypress shows feedback right away. The
   UI never waits for the network to acknowledge input.
2. **Stream, do not batch.** Session events render as they arrive. Merging
   events into one frame per display refresh is fine; holding them longer is
   not.
3. **Resume from the cursor.** After a reconnect a client fetches only the
   events it missed. It never reloads a whole session.
4. **Idle costs nothing.** A session nobody is watching sends no traffic. The
   hub and the daemon use close to zero CPU when idle.
5. **Keep the hot path short.** No blocking calls on the async runtime. The
   relay forwards frames without parsing or re-encoding them.
6. **Measure before claiming.** A performance claim comes with a number and
   how it was measured.

### Ease of use

1. **One step to join.** Adding a machine is one command. Adding a device is
   one pairing step.
2. **Same state everywhere.** Bots, sessions, status and unread marks are
   identical on every device. Window layout, font size and scroll position
   stay per device.
3. **Sessions survive.** A daemon restart, a dropped network or a closed
   client does not end a session.
4. **Defaults over settings.** Pick one good default before adding an option.
5. **Errors say what to do.** An error message names what failed and the next
   step.
6. **All three platforms.** A feature works on Windows, macOS and Android, or
   the change says why one is left out.

### When the two conflict

Choose what the user notices. Lower latency in front of the user beats higher
throughput behind it. Do not add a setting to avoid making the choice.

## Architecture rules

Do not break these without updating the design docs first.

1. **The hub is the only source of truth** for machines, bots, sessions and
   status. Clients cache this state and never own it.
2. **Session content does not pass through the hub.** Messages, diffs and tool
   output travel between client and daemon, end-to-end encrypted.
3. **The relay only forwards.** It routes frames by node id. It does not parse
   or store them.
4. **Session processes outlive the daemon.** Restarting or upgrading `weftd`
   does not kill running sessions.
5. **Only adapters know a CLI's output format.** Everything else speaks the
   session event schema.
6. **Wire types are defined once** in `crates/proto`. TypeScript types are
   generated from them.

## Scope

- One user. No accounts, login, billing or hosted service.
- Clients are Windows, macOS and Android. No browser UI.
- Light theme only. No dark mode for now.
- Build what is needed now. No features or abstractions for later.

## UI

The UI follows the theme described in the README: white ground, near-black
ink, 2 px ink outlines, square corners and a pastel palette. A hard offset
shadow marks only what can be pressed. Logo files are in `docs/design/`.

## Conventions

- **Rust**: stable toolchain. `cargo fmt` and `cargo clippy -- -D warnings`
  pass before a commit.
- **TypeScript**: strict mode.
- **Language**: code, comments, commit messages and the README are in English.
- **Commits**: `<type>(<scope>): <short description>`. Scope is mandatory. The
  body lists the changes as `- ` bullets, one per change.
- **Git**: commit, push and open pull requests only when the user asks.
- **Secrets and private paths**: never commit tokens, pairing links, machine
  addresses or machine-specific paths.
