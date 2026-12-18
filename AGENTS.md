# Working on Weft

**Weft — Weave your thoughts into something real.**

Weft is a personal workbench for one person on Windows, macOS, Android
and iOS. A thread follows a question across devices, agents and projects.
Design each feature around the next step in that question. Make it easy to
bring evidence back to a discussion, a reviewed change or a note.

## Design decisions

- **Keep the reader's place.** Preserve drafts, selection, review comments
  and scroll position while switching views. Hide panes when space runs out.
  Only the user closes them. Keep the active thread identifiable once.
- **Connect work deliberately.** Fork a fixed past for independent work.
  Cite a live source with a reference. Keep a note with its thread.
  Use these plain action names. Let the weave show through relationships,
  patterns and motion.
- **Give the conversation room.** Use one entrance per task. Keep related
  controls together. Align recurring shapes and reserve accent colours for
  identity and state. Reveal labels in place without moving the text.
  Support the same actions by keyboard and touch. Motion should explain
  where an item went or which turn the reader is pointing at.
- **Make the next action obvious.** Keep common actions visible. Group
  related choices, reveal detail on demand and give errors a way forward.
  Fold finished steps. Leave unanswered questions visible. Show copy,
  fork, time and available usage once at the end of the reply.
- **Respond locally.** Reflect input immediately. Stream at most once per
  frame, render nearby turns and resume from the last version. Keep slow
  disk and bulk transfers off interactive paths. Measure cold and warm
  behavior under latency and report the numbers and method.

## Ownership and boundaries

Read [development](docs/development.md) and [security](docs/security.md)
before changing a boundary. Document changes to these rules first.

| Code | Owns |
| --- | --- |
| `crates/proto` | Wire types. Generate `app/src/proto` with `export-ts`. |
| `relay/src` | One Cloudflare Worker, the encrypted Hub catalog and the relay. |
| `crates/common` | Startup, tunnels and release metadata shared by binaries. |
| `crates/daemon` | `weftd`, durable thread state, workspaces, CLI adapters and local credentials. |
| `app/src` | Solid client. Keep pure helpers in `lib`, state in `state` and components in `views`. |
| `app/src-tauri` | Native shell, profile location, platform integrations and local storage. |

- The Hub owns machines, directories, presets, thread identity, status,
  archive revisions and notifications. User titles win. Keep generated
  titles, provider secrets, raw history and content off the cloud index.
- The first client approves peers. Enter the domain separately. One-use
  codes expire in ten minutes. Bind device keys and credentials at enrollment.
  Require fresh signatures for control connections and both signatures for
  handoff. A WAF path is only a filter. Authorize each relay route.
- Keep daemon listeners on loopback. Authenticate with Noise before serving
  work. Keep relay traffic end-to-end encrypted. Change `relay.rs`,
  `tunnel.ts`, `noise.ts` and the Worker route checks together.
  Isolation blocks project copies and provider routes in both directions.
  An isolated machine may initiate a reference to an ordinary machine.
  It cannot receive cross-machine references or notifications.
- A machine is a workspace. Each installed harness has an ID. A thread
  chooses its account or provider, model, effort and directory. Switch at safe boundaries.
  Preserve the source directory and native checkpoint for each run.
  A blank branch uses the project. Remove only unused, clean managed worktrees.
- Serialize mutations in the daemon. Persist before acknowledging. Keep
  prompt IDs stable across retries, compare note versions, and carry the
  observed archive revision with changes. Archived threads can be referenced for reading only.
  Never send to or run an archived thread. Restoration never starts old work.
- Keep CLI formats inside `agent/`. Nest subagent activity under its parent.
  Keep terminals independent of threads. A user-selected thread or a newly
  created parent and child can exchange scoped messages across turns.
  Accept whole-thread references only. Expose ordered native session IDs to agents.
  Reserve note text for the client editor. Bind cross-machine links to
  both live revisions and a blinded scope. A live main turn can register
  a project directory on its own machine. Preserve existing names and the
  general project. Let a live agent create independent threads in registered
  projects and schedule timed or event-driven wakes. Keep
  the subscription and its instruction on the receiving daemon.
  Active main turns may run commands directly between paired, non-isolated
  machines. Require a fresh route, directory check and one claim per job.
- Treat agent output as untrusted. Sanitize Markdown, restrict diagrams and
  document previews, and block remote images. Encrypt caches and backups.
  Preserve installation profiles and device identity across updates.
  Require explicit approval or opt-in for updates.

## Client conventions

- Light theme, warm paper, readable ink and quiet separators. Use one
  surface per task. Keep icons together in `lib/icons.ts` on a 20-unit grid.
  Map names and languages in `lib/filetypes.ts`. Check marks at 16 px
  and in forced colours. Use a small woven mark for each project. Identify
  threads by title and people by message position. Keep desktop cursors
  sharp, white with slate edges. Use mono for code.
- Keep files read-only. Preserve source when previewing, editing a prompt
  or copying attachments. Use `view()` for files and diffs, `confirm()`
  for app prompts, `Select` and `Combo` for choices, and `state/back.ts`
  for layers. Use visible file tabs and let readers arrange files side
  by side. Check keyboard, coarse pointer and widths down to 320 px.
  Gate hover on `(hover: hover)` and motion on `prefers-reduced-motion: no-preference`.
- Use strict TypeScript, hand formatted to 120 columns. Solid 2 writes are
  deferred. Track reads in accessors or effect sources. Use `untrack` for
  deliberate snapshots. Key refreshed rows. Use `readTail` for live rows,
  `related` for earlier panel entries and absolute positions for history.
  Lazy-load large libraries. Put visible strings in `app/src/strings.ts`.

## Verify

Use stable Rust and Node 24.22+ in the 24.x line. Install with `npm ci`
in `app` and `relay`. Run before committing.

```sh
cargo fmt --all --check
cargo clippy --locked --all-targets -- -D warnings
cargo run --locked -p weft-proto --bin export-ts
cargo test --locked -p weft-common -p weftd
(cd app && npm run typecheck && npm test && npm run build)
(cd relay && npm run typecheck && npm run hub -- check my-weft)
cargo clippy --locked -p weft-app -- -D warnings
cargo test --locked -p weft-app
```

Check the generated diff. Use a local Worker and daemon, exercise a real
turn with the affected CLI and inspect the client. Report what ran, what
changed and any platform gaps. The browser build is for development.

## Document, review and ship

- Keep code, comments, commits and primary docs in English. Mirror README
  and docs in `README.zh-CN.md` and `docs/zh-CN`. Keep Chinese prose unwrapped.
  Use README for orientation, guide for workflows, setup for procedures,
  security for trust, limits for constraints and development for internals.
  Refresh stale screenshots. Edit `architecture.html` before rendering the PNG.
- This repository is public. Inspect diffs, images, logs and artifacts.
  Use fictitious addresses and paths. Never publish credentials, pairing
  data, personal identifiers, actual endpoints or machine inventories.
  Report exposure immediately and rotate affected secrets.
- Commit, push and open a PR only on request. Use `type(scope): description`
  with a short bullet body. Group changes by user-visible outcome. Verify
  CI on the reviewed head and use `gh pr merge --squash --match-head-commit <sha>`.
  Squash only. Wait for CI on the resulting `master` commit.
- Only the **Release** workflow changes the root version and creates
  `vMAJOR.MINOR.PATCH`. Build and verify every signed package before pushing
  the version commit and tag. Trial with `dry_run=true` after workflow, Tauri
  or plugin changes. Keep signing secrets in repository secrets.
  Bump `PROTOCOL_VERSION` for incompatible wire changes. Document the
  coordinated upgrade, archive format and data preservation. Deploy
  the matching Worker separately.
- Publish each version once. Never move a release tag or replace an
  uploaded package. Retry a failed publish job with its original artifacts.
- Maintain one current storage layout and one wire protocol. Initialize
  new stores directly. Reject unrecognized data without rewriting it.
