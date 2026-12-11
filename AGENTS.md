# AGENTS.md

Guidelines for AI coding agents working in this repository.

## Project

Weft is a personal workbench for coding agents. Agents run on one or more
machines; Windows, macOS and Android clients drive them and show the same
bots, sessions and status. See [README.md](README.md) for the components and
[docs/design/](docs/design/) for the architecture diagram.

- Default branch: `master`.
- Status: 0.1.0, the first usable version: hub, daemon and app over a direct
  connection. The relay and end-to-end encryption come in 0.2.
- Layout: see the README. `crates/proto` holds the wire types, `crates/common`
  what the two binaries share, `crates/hub` and `crates/daemon` the binaries,
  `app/src` the SolidJS client and `app/src-tauri` the Tauri shell.

## First principles

Every design and code decision is judged by two things: how fast it feels and
how easy it is to use. Ease of use decides what to build. Performance decides
how to build it.

### Performance

Performance means what the user feels, not a benchmark score.

1. **Respond locally first.** A tap or keypress shows feedback right away. The
   UI never waits for the network to acknowledge input.
2. **Stream, do not batch.** Session items render as they arrive. Merging
   updates into one frame per display refresh is fine; holding them longer is
   not.
3. **Resume from the last version.** After a reconnect a client fetches only
   the items that changed after the version it holds. It reloads a whole
   session only when the two sides disagree.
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
   output travel between the client and the daemon that owns the session. In
   0.1.0 that is a direct connection guarded by the shared token; end-to-end
   encryption arrives with the relay.
3. **The relay only forwards** (0.2). It routes frames by node id. It does not
   parse or store them.
4. **Sessions outlive the daemon.** Items are stored as they change, and the
   next prompt resumes the CLI's own session. A turn that was running when
   `weftd` stopped is closed and marked, never left open.
5. **Only adapters know a CLI's output format.** Everything outside
   `crates/daemon/src/agent` speaks session items.
6. **Wire types are defined once** in `crates/proto`. The TypeScript types and
   protocol constants in `app/src/proto` are generated from them: after
   changing the proto, run `cargo run -p weft-proto --bin export-ts` and
   commit the result. Never edit `app/src/proto` by hand.
7. **Shared code has one home.** What both binaries need goes in
   `crates/common`; what the adapters share goes in `agent/mod.rs`; what the
   views share goes in `app/src/lib` or `app/src/views/ui.tsx`. Do not copy a
   helper into a second file.

## Scope

- One user. No accounts, login, billing or hosted service.
- Clients are Windows, macOS and Android. The client also runs in a browser
  (`npm run dev`), for development only.
- Light theme only. No dark mode for now.
- Build what is needed now. No features or abstractions for later.

## UI

The UI follows the theme described in the README: white ground, near-black
ink, 2 px ink outlines, square corners and a pastel palette. A hard offset
shadow marks only what can be pressed. Logo files are in `docs/design/`.

## Versioning

- Semantic versioning, `MAJOR.MINOR.PATCH`, no pre-release suffixes.
- One version for everything, under `[workspace.package]` in the root
  `Cargo.toml`. Every crate and the app inherit it. Only the release workflow
  changes it.
- While the major version is 0, a minor release may break compatibility and a
  patch release may not.
- The wire protocol has its own integer, `PROTOCOL_VERSION` in `crates/proto`.
  Raise it with every incompatible wire change. Nodes exchange it in `hello`
  and refuse a peer that differs, so such a release means upgrading hub,
  daemons and apps together; say so in the commit.
- Tags are `vMAJOR.MINOR.PATCH`.

## Verification

There are no unit tests, by decision. A change is verified by running it:

- `cargo fmt --all --check`, `cargo clippy --all-targets -- -D warnings`, and
  in `app/`, `npm run typecheck` and `npm run build`. CI runs the same, plus a
  check that `app/src/proto` is current and a build of the Tauri shell.
- For behaviour, start a hub and a daemon, run a real turn with the CLI the
  change touches, and look at the client. Report what was run and what it
  showed. Do not claim a change works without having run it.

## Releases

Run the **Release** workflow from the Actions tab with the new version. It

1. sets the version, updates `CHANGELOG.md` from the commit messages
   (git-cliff, `cliff.toml`), commits `chore(release): vX.Y.Z` and tags it;
2. builds `weft-hub` and `weftd` for Linux, macOS and Windows, the app for
   Windows and macOS, and the Android APK;
3. publishes a GitHub release with those files and that version's changelog.

The changelog lists `feat`, `fix`, `perf`, `refactor` and `docs` commits, so
write commit subjects a user of Weft can read. Release from a `master` whose CI
is green.

Android signing uses the repository secrets `ANDROID_KEYSTORE_BASE64` (a
keystore with one key, base64) and `ANDROID_KEYSTORE_PASSWORD`. Without them
the APK is signed with a throwaway key and cannot update an installed app.

## Conventions

- **Rust**: stable toolchain. `cargo fmt` and `cargo clippy -- -D warnings`
  pass before a commit.
- **TypeScript**: strict mode. Solid 2: no reactive reads at a component's top
  level or inside effect callbacks; use `untrack` for a deliberate one-time
  read.
- **Strings**: every string the app shows lives in `app/src/strings.ts`.
- **Language**: code, comments, commit messages and `README.md` are in
  English. `README.zh-CN.md` mirrors the README in Chinese; change both
  together.
- **Commits**: `<type>(<scope>): <short description>`. Scope is mandatory. The
  body lists the changes as `- ` bullets, one per change.
- **Git**: commit, push and open pull requests only when the user asks.
- **Secrets and private paths**: never commit tokens, pairing links, machine
  addresses or machine-specific paths.
