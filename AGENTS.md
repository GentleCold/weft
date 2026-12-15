# AGENTS.md

Guidelines for AI coding agents working in this repository.

## Project

Weft is a personal workbench for coding agents. Agents run on one or more
machines; Windows, macOS, Android and iOS clients drive them and show the same
projects, bots, sessions and status. [README.md](README.md) names the components,
[docs/](docs/) holds the guide, setup, security and limits, and
`docs/development.md` the layout and the UI style. Default branch: `master`.

```
crates/proto    wire types; generates app/src/proto
crates/common   daemon infrastructure (startup, relay tunnels, releases)
relay/src       Cloudflare Worker Hub and relay
crates/daemon   weftd, with the CLI adapters
app/src         SolidJS client: lib (no state), state, views, styles
app/src-tauri   Tauri 2 shell   relay           Cloudflare Worker
```

## Commands

```bash
cargo fmt --all --check
cargo clippy --all-targets -- -D warnings
cargo run -p weft-proto --bin export-ts     # after any change to crates/proto
(cd app && npm run typecheck && npm run build)
(cd relay && npm run typecheck)
(cd relay && npm run dev -- --port <port>) # a relay on this machine
```

CI runs the same, checks that `app/src/proto` is current and builds the
Tauri shell.

## First principles

Ease of use decides what to build; performance, as the user feels it, decides
how. When they conflict, choose what the user notices, and do not add a
setting to avoid the choice.

- **Respond locally first.** Input shows at once; the UI never waits for the
  network.
- **Stream.** Items render as they arrive (one frame per refresh at most).
- **Resume from the last version.** After a reconnect a client fetches what
  changed, not the session.
- **Idle costs nothing**, and nothing blocks the async runtime.
- **A performance claim comes with a number** and how it was measured.
- **Pair explicitly.** Use one command for a machine. On each new device
  enter the Worker domain separately, then scan or paste a one-time code.
  A pairing code cannot select another Worker.
- **Same state everywhere**: projects, bots, sessions, status, unread marks,
  pins, archive, and a session's items, queue, side question and draft.
  Window layout, folded projects, font size and scroll position stay per
  device.
- **Sessions survive** a daemon restart, a dropped network, a closed client.
- **Defaults over settings. Errors say what to do.**
- **All four platforms**, or the change says why one is left out.

## Architecture rules

Update the docs first if one of these has to change.

1. **The hub is the only source of truth** for machines, projects, bots,
   sessions and status. A project is a directory on a machine; a bot
   belongs to one machine and CLI, and selects a model. Each session keeps
   its own effort. The last effort chosen per bot seeds new sessions. A
   session selects a bot and project on that machine
   (`relay/src/catalog.ts`). Clients cache it, on the device as
   well (`lib/cache.ts`), and show a change of their own before the hub
   confirms it (`change` in `state/hub.ts`). A name the user gave a session
   wins over the one its daemon reports.
2. **Session content does not pass through the hub.** It travels between the
   client and the session's daemon, encrypted end to end. A device keeps
   the sessions it opened and asks for what came after (`open { after }`).
   A prompt carries a key and becomes the item with that id, so one the
   device had to send twice is taken once (`state/outbox.ts`).
3. **The relay only forwards** frames between two sockets of a room. It
   never reads content or holds a session key. The Hub authorizes each
   socket upgrade against the live device and its permitted route.
4. **Keep control and session traffic separate.** The personal Worker
   uses TLS for the cloud Hub at `/<prefix>/weft/v1`. Daemons
   listen on `127.0.0.1` only. Session connections use the relay. The tunnel's
   format lives in `crates/common/src/relay.rs` and `app/src/lib/tunnel.ts` /
   `noise.ts`, the route check in `relay/src/cloud.ts`: change them together.
   The relay's paths and key check are a contract with every released node
   and every user's own relay, so changing them is an incompatible change.
5. **A caller proves itself before it costs anything.** A node answers only
   after the Noise handshake; keep what is reachable before it small (limits
   in `relay.rs`).
6. **A pairing code works once**, within ten minutes, and never carries the
   listen key (`relay/src/access.ts` writes it, `app/src/lib/pairing.ts`
   reads it). One Worker owns the index. The first client is the sole
   approver. Only that device can sign enrollment decisions, revoke a
   peer or initiate a handoff. The target must sign acceptance. No timer
   permits takeover. A stable random path prefix fences a custom host at
   the edge. It never authenticates a caller. Bind the approved device's Noise key,
   Ed25519 key and relay credential hash at enrollment. Every new control
   socket requires a fresh, single-use signature over the nonce and exact
   request. A token alone never grants access or changes a device key. Secrets, raw sessions and generated
   titles never enter the cloud index. Backup bytes pass directly between
   client and daemon and are encrypted on the client before retention.
7. **Sessions outlive the daemon.** Items are stored as they change; the
   next prompt resumes the CLI's own session; a turn cut off by a restart is
   closed and marked.
8. **A session keeps its directory** (`Session.cwd`): its project's, or a
   worktree of it. A blank branch uses the project directly. Worktrees are made on request by the daemon under `.weft/worktrees`;
   one with uncommitted changes is never removed.
9. **Only adapters know a CLI's output format.** Everything outside
   `crates/daemon/src/agent` speaks session items. What a sub-agent makes
   is an item with a `parent`, the call that started it: it shows inside
   that call and is no part of the conversation's line (steps, search, the
   last answer).
10. **A command changes a session, a query does not.** Commands go through
    the session's task, which stores the change and tells every device.
    Files, git, extensions, memory files and a search of the directory are
    a `Query`, answered beside the session; so is a file handed over for a
    message (`uploads.rs`), which joins the session only when a prompt
    names it.
    What is asked of a machine and of no session (its directories, a
    search of its sessions' messages, the conversations a CLI keeps by
    itself, the line that says how a session's turn ended) is a
    `MachineQuery`.
    Forks and side questions work on copies of the CLI's conversation; a
    rewind cuts the conversation itself (`session.rs`, `agent/side.rs`).
    A terminal is neither: a shell started in a directory on its machine,
    owned by the machine, not to the session's content (`terminal.rs`). It is no
    item, the agent does not see it, and it ends with the daemon. A device
    follows it by position in what it wrote (`term_open { after }`), and
    every device that follows it has the same shell.
11. **Wire types are defined once**, in `crates/proto`. `app/src/proto` is
    generated; never edit it by hand.
12. **Shared code has one home**: `crates/common` for the binaries,
    `agent/mod.rs` for the adapters, `app/src/lib` and `views/ui.tsx` for the
    views. A file holds one subject.
13. **Agent output is untrusted.** `lib/markdown.ts` sanitizes first; math,
    diagrams, highlighted code and local images are added after, from
    escaped text. Images from the web are never loaded.
14. **The hub decides who is notified** (`relay/src/cloud.ts`). A
    client reports presence and shows what a `Notify` carries, with a line
    of the session that it asks the session's machine for.
15. **Nothing replaces itself unasked.** The hub says which release is the
    newest; updates require a click or an explicit opt-in on the target machine.
16. **An installation is one directory.** The binaries write in their data
    directory only (`data/` beside them, `weft_common::data_dir`), the
    Windows app in `data\` of its folder (`src-tauri/src/storage.rs`), and
    the daemon besides in `.weft/worktrees/` of a repository and, on an
    explicit transfer, a new project directory staged beside it. Saving a
    project can also create missing directories at the submitted path. Nothing new
    goes into the user's home or the system's cache directories except
    explicitly managed user skills in `.agents/skills` and `skills-disabled`,
    their CLI links, explicit edits to the selected harness settings file,
    and the CLIs' own login and update operations.
    Release names and addresses are in `crates/common/src/release.rs`.
17. **An agent runs on its bot's machine, whatever way its model requests
    take.** A machine that cannot reach the provider leaves through one
    other machine (`Machine::via`, kept by the hub). Its daemon gives the
    CLIs an address of its own in the provider's place (`via/door.rs`) and
    hands each request through a tunnel to the other machine's daemon,
    which sends it to a matching provider and nowhere else (`via/exit.rs`). The
    way out is one machine long. New provider keys and bot environment
    overrides live on the daemon. The hub carries only their references.

## Scope

- One user. No accounts, billing or hosted service.
- Windows, macOS, Android and iOS (unsigned IPA). The browser build is for development.
- Light theme only.
- Build what is needed now. Files are read in the app, not edited.

## UI

White ground, near-black ink, 2 px outlines, square corners, pastel fills; a
hard shadow only on what can be pressed (`docs/development.md`). A session is
read far more than it is operated, so the screen stays quiet.

- **Steps fold into one line** once the agent moves on. What needs the user
  never folds away.
- **Outlines are for what stands alone** (a message, a form, a diff, the
  message box). Inside a step, a hairline.
- **One mark per fact**, none for the ordinary case, no sentence where an
  icon says it.
- **Menus are for rare actions.** Keep frequent actions visible. The
  panel's button stands once, in the last pane's bar. Copy, fork and what is
  known of a turn stand on the line under it.
- **Ask in the app**: `confirm()` from `state/ui.ts`, never `window.confirm`.
  What the agent asks is one `.ask` card.
- **Panes hide, they do not close**; only the user closes one.
- **Code is set in mono** (`<code>` or the class `mono`).
- **Avatars are patterns on a tile** (`views/avatar.tsx`) given by the hub; nobody picks.
- **Icons are one hand**: lines in a square of 20 (`views/ui.tsx`, file marks in
  `views/fileicon.tsx`), as heavy at every size, ends and corners square. A
  folder and a page are one drawing in both.
- **A focused field shows the caret, not a frame.**
- **Lists open from `Select` and `Combo`** (`views/pick.tsx`), never a native
  `<select>` or `<datalist>`.
- **`:hover` only inside `@media (hover: hover)`**; touch gets another way in.
- **Motion only under `prefers-reduced-motion: no-preference`.**
- **A phone is a narrow window** (`styles/narrow.css`, at most 760 px) **with
  a coarse pointer** (`styles/touch.css`): a change is looked at in both.
- **What opens over the session is a layer** in `state/back.ts`, so a
  phone's back button closes it before it leaves the app.
- **Files and diffs open in the viewer** with `view()` (`state/ui.ts`),
  each under a tab: beside or below the sessions where the window has the
  room, a layer over them where it has not.
- **Refetched lists are keyed** (`<For keyed>`), so rows keep what is open.
- **The page holds a part of a session** (`views/page.ts`): whole turns
  around where the reader is. What is made from every item of a session
  reads them through `readAll` (`state/sessions.ts`) instead of following
  each one.
- **Preserve source.** Preview headings without their prefix and files as
  inline objects. Editing and copying keep the original content.
- Diagrams keep Mermaid's forest theme.

## Conventions

- **Rust**: stable; `cargo fmt` and clippy clean before a commit.
- **TypeScript**: strict, formatted by hand at 120 columns, no prettier.
- **Solid 2**: no reactive reads at a component's top level or inside an
  effect's callback (`untrack` for a deliberate one-time read). A write takes
  effect later: never read back what was just written.
- **Strings** the app shows live in `app/src/strings.ts`. The Worker selects the notice.
- **Large libraries** (KaTeX, highlight.js, Mermaid) load on first use.
- **Language**: code, comments, commits, `README.md` and `docs/` in English,
  with no Chinese in them. `README.zh-CN.md` and `docs/zh-CN/` mirror them;
  change both together. Chinese prose is not hard-wrapped.
- **Docs**: the README stays short. Behaviour goes in `docs/guide.md`, steps
  and quoted messages in `docs/setup.md`, the rest in `security.md`,
  `limits.md`, `development.md`. Pictures are retaken when they go stale;
  edit `architecture.html`, not its PNG.
- **Commits**: `<type>(<scope>): <description>`, scope mandatory, body as
  `- ` bullets. One commit per piece of work a user would name; small changes
  and follow-ups to unpushed work are folded in. Subjects feed the changelog,
  so a user can read them.
- **Git**: commit, push and open pull requests only when the user asks.
  Merge pull requests with **Squash and merge** only. Use a conventional
  PR title and a short bullet summary for the squash commit. Verify CI on
  the reviewed head and pass its SHA to `gh pr merge --squash --match-head-commit`.
  Do not merge or rebase individual branch commits onto `master`.

## Verification

There are no unit tests, by decision. Run the commands above, then start a
Worker Hub with its relay and a daemon (`--relay ws://127.0.0.1:<port>`), run a real turn
with the CLI the change touches and look at the client. Report what was run
and what it showed.

## Versioning and releases

- One version for everything, in the root `Cargo.toml`; only the release
  workflow changes it. Tags are `vMAJOR.MINOR.PATCH`. While the major is 0, a
  minor release may break compatibility, a patch release may not.
- `PROTOCOL_VERSION` in `crates/proto` rises with every incompatible wire
  change. Peers that differ refuse each other, so hub, daemons and apps
  upgrade together; say so in the commit.
- Wait for CI on the squash commit itself. Release with the **Release**
  workflow from a green `master`. It sets the
  version, writes `CHANGELOG.md` (git-cliff), tags, builds the binaries, the
  apps and `latest.json`, and publishes. The tag is pushed before anything
  is built: after a change to the workflow, the Tauri shell or its plugins,
  make a trial run first (`-f dry_run=true`).
- The relay is not part of a release; every user deploys their own.
- Signing uses repository secrets: `ANDROID_KEYSTORE_BASE64` and
  `ANDROID_KEYSTORE_PASSWORD` for the APK, `TAURI_SIGNING_PRIVATE_KEY` for
  desktop updates (public half in `tauri.conf.json`). A new key means every
  installed app is installed again by hand.

## The repository is public

What is pushed stays readable: source, commit messages, issues, pull
requests, release notes, workflow logs, pictures.

- **Nothing private goes in**: no token, key, password or pairing code; no
  address of a real relay, hub, machine or provider; no person's domain or
  e-mail; no path or model list of a real machine.
- **Examples use made-up values**: `relay.example.com`, `<token>`.
- **Secrets a workflow needs are repository secrets**; no step prints them.
- **Look before a push**: read the diff, the messages and the pictures.
- **If something got out, say so at once.** A later commit does not take it
  back: the secret is replaced, and the history rewritten if the user wants.
