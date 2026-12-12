# AGENTS.md

Guidelines for AI coding agents working in this repository.

## Project

Weft is a personal workbench for coding agents. Agents run on one or more
machines; Windows, macOS and Android clients drive them and show the same
bots, sessions and status. See [README.md](README.md) for the components,
[docs/](docs/) for the guide, setup, security and limits, and
[docs/design/](docs/design/) for the architecture diagram and its source.

- Default branch: `master`.
- Status: 0.1.0 is the first release: hub, daemon and app meet through the
  relay, and every connection is encrypted from end to end.
- Layout: see `docs/development.md`. `crates/proto` holds the wire types, `crates/common`
  what the two binaries share, `crates/hub` and `crates/daemon` the binaries,
  `app/src` the SolidJS client, `app/src-tauri` the Tauri shell and `relay`
  the relay, a Cloudflare Worker.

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
   one pairing step: a code to scan or to paste. Nobody types an address or
   a token into the app.
2. **Same state everywhere.** Bots, sessions, status and unread marks are
   identical on every device, and so is what belongs to a session: its
   items, queue, side question and the draft in its message box. Window
   layout (the panes, their widths and which session each shows), font size
   and scroll position stay per device.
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
   output travel between the client and the daemon that owns the session,
   encrypted from end to end.
3. **The relay only forwards.** It joins two WebSockets by room and node id
   and passes their frames on as they are. It does not parse or store them
   and holds no key. The one thing it checks is that whoever listens in a
   room shows the room's listen key.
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
   `crates/common` (the listener and the first frame of a peer are in
   `serve.rs`); what the adapters share goes in `agent/mod.rs`; what the
   views share goes in `app/src/lib` or `app/src/views/ui.tsx`. Do not copy a
   helper into a second file. A file holds one subject: the wire types are
   split by who speaks them (`crates/proto/src`), the hub's state by what it
   is about (`crates/hub/src/state`), the styles by screen
   (`app/src/styles`, in the order `app.css` imports them).
8. **A command changes a session, a query does not.** Prompts, answers, the
   queue, the draft and side questions are `ClientToDaemon` commands handled
   by the session's task, which stores what they change and tells every
   device. Files, git and extensions are a `Query`, answered by the daemon
   beside the session (`workspace.rs`, `agent/extensions.rs`) without
   touching it. A side question is answered by a copy of the conversation
   (`agent/side.rs`) and never becomes an item. A fork is copied by its
   source's task: the items go over in one store write, and the hub lists
   the new session only once the daemon has answered. The CLI's own
   conversation is copied at the fork's first turn, from the point the
   source had reached (`Meta.mark`) when it was forked. Going back is the
   same copy from an earlier point: every message of the user is stored
   with the point the conversation had reached before it (`items.point`),
   and `Rewind` cuts the items from that message on and makes its point the
   session's origin.
9. **Agent output is untrusted.** `app/src/lib/markdown.ts` sanitizes the
   parsed Markdown first. Math, diagrams, highlighted code and images from
   the agent's machine are added after the sanitizer, from escaped text.
   Images from the web are never loaded.
10. **A session keeps its directory.** `Session.cwd` is set when the session
    is created and never changes: the CLI keeps its own session by
    directory. A bot's directory is only the default for new sessions.
    Worktrees are made and removed by the daemon (`worktree.rs`), always
    under `.weft/worktrees` of the repository, and one with uncommitted
    changes is never removed.

11. **The hub decides who is notified.** A client reports only whether
    someone is at it (`Presence`, from `app/src/state/presence.ts`) and
    shows what a `Notify` carries. Which states want a look, the wait
    before a notice, which devices count as in use and the push are in
    `crates/hub/src/state/notices.rs`; the wording of a notice and the push
    format are in `crates/hub/src/push.rs`. A session is marked read only
    by a device someone is at (`looking` in `app/src/state/ui.ts`).
12. **A pairing code works once.** It carries where the relay is, the hub's
    room there and a secret the hub trades for the token, once, within ten
    minutes. It never carries the listen key. The hub keeps
    the secrets in its database, so `weft-hub pair` and the running hub
    share them. `crates/hub/src/pairing.rs` writes the code and
    `app/src/lib/pairing.ts` reads it: change the format in both.
13. **Every connection is a tunnel through the relay.** There is no direct
    route: the hub and the daemons listen on `127.0.0.1` only, and a tunnel
    ends at the node's own listener (`relay::listen` pipes it to the local
    `/ws`), so nothing above the socket knows about the relay. Nothing on
    the wire carries an address of a hub or a machine. The socket to the
    relay goes straight or through the HTTP proxy that the environment
    names (`crates/common/src/proxy.rs`); a relay on this machine is always
    reached straight, which the test relay counts on. The room, the listen
    key and the tunnel's format (the Noise handshake and its prologue, the
    flag byte, the piece size) are written in `crates/common/src/relay.rs`
    and read in `app/src/lib/tunnel.ts` and `noise.ts`; the relay checks
    the listen key in `relay/src/index.ts`. Change them together. The
    relay's paths (`listen`, `connect`, `accept`) and its key check are a
    contract with every released hub, daemon and app, and each user deploys
    the relay on their own, so a change to them counts as an incompatible
    wire change.
14. **A caller proves itself before it costs anything.** A node answers a
    tunnel only after the Noise handshake, which needs the token or the
    secret of a pairing code and names the node it is meant for. Until
    then a caller gets small frames, ten seconds and one of a bounded
    number of places, and a newer caller pushes out the oldest (the limits
    are constants in `relay.rs`). Keep whatever is reachable before the
    handshake this small. A request to the relay itself costs its owner a
    part of the plan's allowance whatever the answer is, so the only place
    to refuse a stranger for free is in front of it: `Meeting::fence` in
    `relay.rs` writes the Cloudflare rule that lets through only paths in
    the hub's room (`weft-hub fence`). It follows the relay's paths; change
    them together.
15. **The hub says which release is the newest; nothing replaces itself
    unasked.** The hub asks when a device connects or says someone is at
    it, at most once an hour (`look_for_release` in
    `crates/hub/src/state/release.rs`), and sends `Release`. A client only
    holds that version against its own, the hub's and the machines'
    (`app/src/state/update.ts`). The desktop app replaces itself on a
    click (`app/src/lib/update.ts`, the Tauri updater), the Android app
    opens the new package, and the hub and the daemon are replaced by
    their `update` command, which never restarts them. Where the releases
    are and what their files are called is written once, in
    `crates/common/src/release.rs`; the release workflow gives the files
    those names, and the app's updater reads the same `latest.json` from
    the address in `app/src-tauri/tauri.conf.json`. Change them together.

## Scope

- One user. No accounts, login, billing or hosted service.
- Clients are Windows, macOS and Android. The client also runs in a browser
  (`npm run dev`), for development only.
- Light theme only. No dark mode for now.
- Build what is needed now. No features or abstractions for later.

## UI

The UI follows the theme described in `docs/development.md`: white ground, near-black
ink, 2 px ink outlines, square corners and a pastel palette. A hard offset
shadow marks only what can be pressed. Logo files are in `docs/design/`.

A session is read far more often than it is operated, so the screen stays
quiet:

1. **Steps read as one line.** The thoughts, tool calls and answered
   permission requests of a turn show while the agent works and fold into
   one line once it has moved on. What needs the user (an open permission
   request, a question, a failure count) is never folded away.
2. **A step is a line, not a box.** An outline is for what stands on its
   own: the user's message, a form, a diff, the message box. Inside a step,
   output gets a hairline.
3. **One mark per fact.** A state is shown once. The ordinary case (a step
   that finished, a session that is idle and read) has no mark. Where an
   icon says it, no sentence repeats it: the point of a fork is a mark, the
   icon's name is its tooltip.
4. **One menu per header.** Actions used rarely (rename, delete, new session
   elsewhere, edit bot) live in the ⋯ menu; a header keeps at most one other
   button beside it. The panel's button stands once on screen, in the bar
   of the last pane, and does not move the user into that pane. What is
   done to an answer (copy, fork) stands on the line under the last turn,
   with what is known of the turn (model, context length).
5. **Questions are asked in the app.** Use `confirm()` from `state/ui.ts`,
   never `window.confirm` or `window.prompt`. Text is edited where it shows.
   What the agent asks, a permission request or a question form, is one
   card built from the `.ask` parts: a band that says what is asked, the
   answers one a line, the buttons. Answered, it is a quiet line.
6. **Panes hide, they do not close.** `state/ui.ts` keeps the panes of this
   device and shows as many as the window fits, the user's among them. A
   session shows in at most one pane. Only the user closes a pane. The
   user sets the widths by dragging; no pane gets narrower than `PANE_MIN`.
7. **Code is set in the mono font.** What is code where it stands (a
   command, a path, a branch, a model's id, an address) takes `var(--mono)`:
   a `<code>`, or the class `mono` on other elements and on the fields they
   are typed into. The font ships with the app; do not name another first.
8. **Avatars are patterns.** A bot's avatar is a tile of shapes in white,
   the tile's colour and ink, outlined in ink: no faces, no figures. The
   hub gives a new bot one; nobody picks. The one figure is the user's own
   mark beside their messages.
9. **A field shows the caret, not a frame.** A text field or the message
   box gets no outline and no shadow when it takes the focus. Buttons and
   the other controls keep the ink ring for keyboard focus.
10. **Diagrams keep Mermaid's forest theme**, drawn the classic way (set in
    `app/src/lib/markdown.ts`). They are the one place that does not take
    the app's palette.
11. **Lists open from our own fields.** A choice among a few is a `Select`,
    a field with suggestions a `Combo` (`app/src/views/pick.tsx`); no native
    `<select>` or `<datalist>`, which each system draws its own way.
12. **Hover is for pointers.** Every `:hover` look stands inside
    `@media (hover: hover)`: on a touch screen it would stay on what was
    last tapped. What only shows under the pointer has another way in for
    touch (a tap, a menu).
13. **Lists that are fetched again are keyed.** A `<For>` over rows that
    come fresh from the daemon (a directory, git status, extensions) takes
    `keyed={(row) => id}`, so a refetch keeps the rows and what is open in
    them.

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

- `cargo fmt --all --check`, `cargo clippy --all-targets -- -D warnings`, in
  `app/`, `npm run typecheck` and `npm run build`, and in `relay/`,
  `npm run typecheck`. CI runs the same, plus a check that `app/src/proto`
  is current and a build of the Tauri shell.
- For behaviour, start a hub and a daemon, run a real turn with the CLI the
  change touches, and look at the client. Report what was run and what it
  showed. Do not claim a change works without having run it.
- Every run needs a relay. `npx wrangler dev` in `relay/` runs one on this
  machine; start the hub and the daemons with `--relay ws://127.0.0.1:<port>`
  (a bare address means `wss://`).

## Releases

Run the **Release** workflow from the Actions tab with the new version. It

1. sets the version, updates `CHANGELOG.md` from the commit messages
   (git-cliff, `cliff.toml`), commits `chore(release): vX.Y.Z` and tags it;
2. builds `weft-hub` and `weftd` for Linux, macOS and Windows, the app for
   Windows and macOS, and the Android APK;
3. writes `latest.json`, which names the version and, for Windows and
   macOS, the file that updates an installed app and its signature;
4. publishes a GitHub release with those files and that version's changelog.

The changelog lists `feat`, `fix`, `perf`, `refactor` and `docs` commits, so
write commit subjects a user of Weft can read. Release from a `master` whose CI
is green.

The tag is pushed before anything is built. After a change to the workflow,
the Tauri shell or its plugins, make a trial run first (the workflow's "Trial
run" box, `-f dry_run=true`): it builds the same files from the commit as it
stands, keeps them with the run for three days, and commits, tags and releases
nothing.

The relay is not part of a release. Every user deploys `relay/` to their
own Cloudflare account (`npx wrangler deploy`), and deploys it again when a
release says the relay changed.

Android signing uses the repository secrets `ANDROID_KEYSTORE_BASE64` (a
keystore with one key, base64) and `ANDROID_KEYSTORE_PASSWORD`. Without them
the APK is signed with a throwaway key and cannot update an installed app.

The desktop app's updates are signed with the repository secret
`TAURI_SIGNING_PRIVATE_KEY` (made by `npx tauri signer generate`, without a
password); its public half is `plugins.updater.pubkey` in
`app/src-tauri/tauri.conf.json`. An installed app takes only an update that
this key signed, so a new key means every desktop app has to be installed
again by hand. The release workflow turns the signing on
(`tauri.updater.conf.json`); a plain `tauri build` needs no key.

## Conventions

- **Rust**: stable toolchain. `cargo fmt` and `cargo clippy -- -D warnings`
  pass before a commit.
- **TypeScript**: strict mode, formatted by hand at 120 columns; there is no
  prettier. Solid 2: no reactive reads at a component's top level or inside
  effect callbacks; use `untrack` for a deliberate one-time read. A write to
  a signal or store takes effect later, so code never reads back what it
  just wrote: it keeps the value in a plain variable.
- **Strings**: every string the app shows lives in `app/src/strings.ts`. The
  one exception is the text of a notice, which the hub writes
  (`crates/hub/src/push.rs`) because a push reaches a phone without the app.
- **Large libraries** (KaTeX, highlight.js, Mermaid) load on first use, with
  a dynamic `import()`. They stay out of the main bundle.
- **Language**: code, comments, commit messages, `README.md` and `docs/`
  are in English. `README.zh-CN.md` and `docs/zh-CN/` mirror them in
  Chinese; change both together. The English pages carry no Chinese: they
  name the app's buttons by what they mean.
- **The README stays short**: what Weft is, how it fits together, the
  commands of a quick start and where the rest is. How a feature behaves
  goes in `docs/guide.md`, a step or an error message in `docs/setup.md`,
  what is protected in `docs/security.md`, what is missing or untested in
  `docs/limits.md`, building and the layout in `docs/development.md`.
- **Setup steps live in `docs/setup.md`**, written for a person and an
  agent alike: every step has a check, and the programs' messages are
  quoted. Update the quotes when a message changes, and the README's quick
  start when a command does.
- **Pictures in the docs**: `docs/screenshots` holds captures of a real
  session in a throwaway project; retake them when a change alters what
  they show. `docs/design/architecture.png` is a capture of
  `architecture.html` at 1200 px, twice the density; edit the HTML, never
  the PNG. Neither may show a real path, address, token or model list.
- **Chinese prose is not hard-wrapped.** A line break inside a paragraph
  renders as a space between two characters.
- **Commits**: `<type>(<scope>): <short description>`. Scope is mandatory. The
  body lists the changes as `- ` bullets, one per change. A commit is one
  piece of work that a user of Weft would name: a feature, a fix, a
  refactor. A small change does not get a commit of its own: it goes into
  the commit of the work it belongs to, and follow-ups to work that is not
  pushed yet are folded into its commit.
- **Git**: commit, push and open pull requests only when the user asks.

## The repository is public

Anyone can read what is pushed, and it stays in the history: the source, the
commit messages, issues and pull requests, release notes, and the log of
every workflow run.

1. **Nothing private goes in**, in any of those places: no token, key or
   password, no pairing code or link, no address of a real relay, hub,
   machine or model provider, no domain or e-mail address of a person, no
   path of a real machine, no model list of a real provider.
2. **Examples use made-up values**: `relay.example.com`, `host:port`,
   `<token>`.
3. **What a workflow needs to keep secret is a repository secret.** It is
   never a file in the repository, and no step prints it.
4. **Look before a push.** Read the diff and the commit messages for the
   above. Pictures count: a screenshot shows paths, addresses and names.
5. **If something got out, say so at once.** Deleting it in a later commit
   does not take it back: the secret has to be replaced, and the history
   rewritten if the user wants it gone.
