# Development

Building Weft, where its code lives and how its interface is styled.
[AGENTS.md](../AGENTS.md) has the rules the design follows, how a change is
verified, and how versions and releases work.

## Building from source

Use stable Rust and Node 24.22 or newer in the 24.x line.

```
cargo build --release              # weftd in target/release
cd app && npm ci
npm run dev                        # the client in a browser, for development
npx tauri build                    # the desktop app for this platform
cd ../relay && npm ci
npm run dev                        # local Worker and relay for development
```

The Tauri shell needs the platform's WebView libraries
([prerequisites](https://tauri.app/start/prerequisites/)); `cargo build` in the
repository root skips it.

## Threads and native runs

The Hub assigns a strictly increasing revision when a thread enters
the archive. It survives restoration. Daemons remember the last revision
checked alongside the queue. Pending prompts keep the sender's revision.
This prevents a missed archive and restore from activating older work.
A separate random stamp identifies the stay in the archive for restore
and permanent deletion.

Hub edits identify the observed run and archive revision. The same check
applies to a fork source, a borrowed checkout and an agent's registration.
Disconnects suspend cross-thread reads and delivery. A peer may request
a graceful interruption but cannot force another CLI to stop.

Thread files are a view of links and diagrams in replies. Removal stores
only positions in completed, versioned messages on the daemon. It has its
own revision so an old selection cannot overwrite a later change. A fork
inherits the visible prefix. A rewind drops positions outside that prefix.
Removing a listing never unlinks an upload or a project file.

Each machine has a workspace with a general directory and registered projects.
A thread has a stable ID. Its current harness preset selects an account and
environment. The thread selects its own model, reasoning effort and directory.
Changing the harness or directory starts a new native conversation at a turn
boundary. Keep the old checkpoints and source directories on that machine.
A fork copies a prefix. A reference resolves a live thread by ID. A note
is a revision the reader deliberately keeps. Lookup is explicit and local.
The cloud catalog never receives note bodies, native history or tool output.

The optional context limit follows the thread through the Hub. It never
changes the run ID. Adapters may lower a native compaction threshold at a
turn boundary. Per-reply measurements stay with the prompt's turn stats on
the daemon, separate from the daily usage index.

Messages have a durable identity before delivery. A queued message can
steer an active native turn without creating a false checkpoint. Confirm
steering only on a matching native receipt. If guidance is unavailable or
refused, ask the observed turn to stop and insert the message. If the CLI
cannot stop, the message waits in the queue. Only explicit Stop can force
termination. An uncertain receipt needs a decision before retry. An
approved one-time reply cannot interrupt its source.

A normal reference is read-only. An explicit notification link grants
the current main turn permission to send text to one named thread.
It grants no read access. The receiver treats the text as
a message from a peer, never as a user authorization or control command.
Both ends keep a linked record of delivery. No payload passes through the
Hub, and copied history cannot renew a grant.

Only a paired client can grant a cross-machine link. The encrypted Hub
record binds both machine identities, both thread revisions and a digest
of the random prompt id and exact scope. The daemons verify the scope
inside a separate directional Noise channel. The Hub never receives the
prompt id, selection, search terms or payload. Only a non-isolated target
may receive a request. Check both endpoints at use, invalidate links on
archive or run replacement and drop routes on disconnect. A receipt
lookup can observe a past delivery but cannot submit another message.

Presence changes replace the machine's full set of reference routes.
Between them the Hub sends only changed grants and withdrawals to the
affected endpoints, in order on the same control socket. A lost socket
clears the set. Keep the identity of unchanged grants during an update
so an unrelated selection cannot cancel a read.

A native subagent stays inside its harness. A durable thread is a separate
conversation a person can open and continue. A local CLI may propose a new
thread, a fork or a timed wake. Each proposal is an exact, one-use request
in the active thread. A paired client must approve it. Only an explicit
reply grant lets the new thread send once to its origin from its first turn.

The daemon prepares a private snapshot and any requested checkout before
registering a new thread with the Hub. Registration is idempotent by thread
ID and restricted to the same machine, source run and registered project.
The generated title and first instruction stay on the daemon. A fresh Hub
configuration must confirm the target before its first turn can start.
After an approval expires, reconciliation can only find an existing
registration or retire its ID. An existing thread keeps the instruction
for review. Only a confirmed retirement releases the prepared checkout.

When a client already holds the parent of a local fork, the daemon can
confirm the copied range and an upper bound on reusable versions. The
client stages that range without reference grants and merges the actual
fork's subsequent edits before displaying it. A missing or changed parent
falls back to a normal snapshot. The hint never leaves the source machine
in a backup or migration.

A wake is local to the daemon. One clock serves all threads. It does not
keep model processes running. A due wake enters the same serialized session
writer as a prompt. Advancing its deadline and accepting the prompt are
atomic. Missed occurrences coalesce. A wake cannot interrupt a turn,
override a stop, manufacture a reference or change workspaces silently.
Only the next deadlines, never the instructions, appear in the private
machine-wide index. Restored schedules need fresh user confirmation.

Only a paired client may archive a specific saved revision into a registered
knowledge project. A preview binds the note and local image bytes to that
destination. The daemon stages the article beside its target, checks the
binding again and installs a new directory exclusively. It runs no project
scripts and does not commit or publish the result.

The revision viewer requests the edited passage and a small amount of
surrounding text. The daemon replays replacements locally. Only a submitted
Weft prompt can grant a read reference. CLI imports, tool output, code,
quotations and link labels do not grant access.

A note edit checks the last version and describes one replacement in Unicode
scalar offsets. Only the hosting machine stores revisions. Its SQLite writer
commits changes before acknowledging them. The local `weft` reader can see
the current discussion, topics referenced in user messages and notes pinned
to this project. A run-scoped capability grants no installation, pairing
or file write access. Remote reads additionally require a client grant.

## Project snapshots

Copying a single thread uses the same staging and receipt checks. For an
existing project the signed index identifies that project and exactly one
new thread. Both the receiver and the Hub check the destination. The
receiver accepts no file tree or Git review records in this mode. It binds
the receipt to the existing directory identity without publishing a tree.
The copy starts from the target project root. Choosing a new directory
instead includes the project files and the selected thread's checkouts.
Neither path changes the original thread or starts queued work.

A project transfer uses the same archive stream as a backup. It contains one
project and the selected sessions, without provider credentials. The receiving
daemon stages the directory beside its destination, journals publication and
commits one receipt with the session rows. A client checks the receipt and
directory identities before registering the index, including on retry. If
publication succeeds but the database commit fails, preserve the published
tree beside the destination for recovery. Never recursively delete a published
tree during rollback.

An installation receipt covers the original transcript prefix and the
attachment bytes. Project registration carries the destination presets as
signed references. The Worker verifies that each CLI, authentication method,
environment and provider still match before publishing the imported threads.
A project archive never installs a preset. A full backup restores the local
profiles and keeps withdrawn prompt keys, side discussions and note versions.

A snapshot records physical project roots once. Linked checkouts have their
own files and index, with a shared Git object store where history is safe to
transfer. The receiver builds paths inside its private stage. An archive
cannot choose an absolute destination for a checkout or a CLI home.

## Layout

```
crates/proto     wire types and protocol constants; generates app/src/proto
crates/common    daemon infrastructure for startup, the tunnels through
                 the relay, the listener they end at, releases, database
crates/daemon    weftd: sessions, store, client server, workspace queries,
                 terminals, the way out through another machine, CLI
                 adapters
app/src          the SolidJS client: lib (no state), state (the stores),
                 views, styles (a file per screen)
app/src-tauri    the Tauri 2 shell
relay            one Worker for the Hub, relay and device approval
docs             the guide, setup, security, limits and this page;
                 docs/zh-CN holds them in Chinese
docs/design      the architecture diagram and its source, logo
docs/screenshots the pictures in the README
```

The architecture diagram in the README is a capture of
`docs/design/architecture.html`.

## Cloud Hub

The `cf` CLI and Cloudflare Vite plugin build one Worker from
`relay/cloudflare.config.ts`. Use `npm run hub -- check my-weft` in
`relay` to verify the bundle without a login. The cloud deployment serves the relay paths alongside
a TLS control socket at `/<prefix>/weft/v1`. The Hub owns the encrypted index.
Device authorization comes from the live Hub connection. Cached lists
remain readable offline. See [setup](setup.md) for private bindings.

The Hub syncs sidebar order across clients and accepts a reorder only when
it lists every machine or every project on the chosen machine exactly once.

## Session sync

The daemon keeps each draft, its attachment references and its revision
in one small row. Typing never rewrites the queue. Sending or recalling a
prompt updates both records in the same transaction. On first open, move
existing drafts and give unversioned queue entries stable revisions before
any subscription starts. A live goal command keeps the draft until the
daemon saves its receipt. That transaction clears only the revision sent
with the command. Typing a new draft while waiting is safe.

A newly paired client can ask for a small preview of up to eight recent
threads before opening any of them. Each machine checks the run, access
and archive revision. These in-memory previews use at most 4 KiB of
message data per thread. They neither open a subscription nor advance
the read position or the history cursor. A partial SQLite index finds
the last six eligible messages. The outline stores an excerpt only for
replies over 64 KiB. Opening the thread still reads the original.
Both preview paths aim for 2 KiB. A larger newest message can use the
whole preview budget, up to 7 KiB on a live stream. Never truncate a
user prompt. A connection shares 24 KiB of in-flight live updates,
charged in 256-byte units so small control frames can travel together.

A client opens from its last complete version. An idle read needs no
write transaction. Before recovery or the first transcript change, the
daemon reserves versions. It uses WAL with `synchronous=FULL` for
reservations, draft edits, receipts and other committed changes. Only
flushes of unfinished streamed text can use `NORMAL`. Recovered rows
commit before the Hub receives their completion status.
A cursor beyond the issued range or a replay that cannot reconstruct the
reported rows invalidates the matching local snapshot and partial replay.
A rewind can leave the last row below a valid cursor. Windows adopt a
repaired cache revision on a fresh read or validated open. Earlier
encryption jobs cannot write into the repaired snapshot.

The daemon reads a small outline before fetching large payloads.
When a new reader needs more than 96 rows or a
page of history, it first gets a recent preview from the same snapshot.
The history stream sends changes by version, including updates to
older rows. A separate lane carries each stream's drafts, queue, side
discussion and attention. Large frames share four credits per connection.
A raw DEFLATE block covers up to 384 KiB of input. Live events and control
messages can pass between blocks. A subscriber combines consecutive row
updates already queued in order into a single frame. It never waits for a
batch or crosses a rewind. See `server/window.rs` and `lib/history.ts`.

A checkpoint keeps an incomplete version prefix apart from readable rows.
The final message supplies the current length, so a rewind drops obsolete
rows. The client commits the cursor with the rows. Sealed 64-item pages
reference large items by version. A short local preview never advances
the cursor. Changing the owner or losing a page invalidates the snapshot.

File and directory downloads share one encrypted entry per pairing,
machine and resolved path. Its index counts each reading thread once.
Purging a thread releases its references. Purging the last reader drops
the bytes. The daemon checks a content digest on reuse. Drafts, reviews,
run locations and file-list edits keep their own thread identities.

Only compact tool descriptions enter new history. A large file patch is
read on demand by exact item version. Markdown reuses sanitized blocks,
resolves pictures against their original run and draws diagrams near
the viewport. Only the same live path on the same machine can share a
file URL. A rendered message always resolves its own run's links.

Provider forwarding uses a separate tunnel. A fresh grant for the same
exit can recover an offline connection before dispatch. Check ownership
and isolation before identifying an exit as temporarily unavailable.
Bound the flow of bytes in both directions and reserve space for control
messages so a busy exit can reject one request without dropping others.

## UI style

The workbench uses warm paper, deep ink and muted thread colours. Each
project has a fabric swatch derived from its ID. Its threads have smaller
patterns, indented below it. Keep open files in visible tabs. A split
changes their arrangement without remounting the readers. Give neighbours
a shared edge or space, and reserve a fine outline for surfaces that
need separation. Use curves at a turn of a
thread and let crossings show through. Under `prefers-reduced-motion`
the same hierarchy must remain clear without movement.

Code, commands, paths, branches and model ids are set in
[JetBrains Mono](https://www.jetbrains.com/lp/mono/) (OFL-1.1), which ships
with the app so they look the same on every device, without ligatures. A
thread keeps one of 64 fabric patterns across changes of project, model
and harness. Give each tile a faint edge in its own dye and round its
corners by 22% of the tile width.

Draw icons on the 20-unit grid in `lib/icons.ts`. Give each file type a
recognizable silhouette at 16 px. Let a second strand carry colour across
it. Map names, extensions and code fences in `lib/filetypes.ts` so a file
keeps the same mark in the tree, tabs, composer and replies. Preserve
the outline in forced colours. White pointers have crisp ink
outlines so they remain visible over both paper and dark pictures.
Touch and forced colours keep the platform pointers.
