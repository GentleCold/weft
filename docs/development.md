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

When the latest turn starts before the live window, the edits panel
uses the turn index and the related-items index to page backward to that
prompt. Each edits page identifies its prompt. Ignore unscoped pages
from older daemons to keep unrelated patches out of the summary.

Clients send the on-demand account quota query to daemons from 0.1.32.
From 0.1.33, clients query the daemon for local Git worktrees by registered
project ID. The daemon advertises `worktree_discovery` at registration and
the Hub advertises the matching feature to clients. Reuse accepts a thread revision or a discovered branch
with a stamp identifying the selected directory and branch. Older
Hubs reject a branch in place of a revision. With discovery, a revision
from an older client must still match the source thread and checkout at
preparation and publication. Keeping the current thread's own location does
not require a lookup. The daemon resolves and verifies
the checkout again before use. A live main turn can request a location change
on its own thread. Only a successful, idle turn reports that request to the
Hub. The Hub checks owner and revision and uses the usual two-phase run
switch. The writer checks the turn and directory identity before saving the
previous checkpoint. The request expires on rewind or when another turn starts.
Git discovery supplies the branch and checkout path over the device channel.
On transfer, index current checkouts before earlier run directories so a
reused branch still resolves to the current folder. Earlier copies receive
distinct restore paths. The receiver records its naming choice in the
installation receipt. Project copies requiring alternate names need a
Hub that advertises thread switching. If a checkout was renamed, the project layout can
bind multiple source threads to one folder regardless of their recorded
branch names. Copied directories without Git metadata require a live binding
and a local installation receipt. The daemon verifies the folder again
after Git validation. Before publishing either a new thread or a switch,
the Hub rechecks the live project, path and branch binding reported by
the daemon for a plain installation. Plain checkouts require a receipt with
the installed path and filesystem identity. Earlier receipts still support
installation checks but cannot establish plain checkout ownership for reuse.
When copying again, enumerate a verified plain checkout independently of
the parent repository's Git excludes. Keep the usual private file exclusions.
Before exporting a linked checkout, verify that its Git common directory
matches the selected repository. Scheduled wakes recheck the receipt and
directory identity of a plain installation and reject a change of checkout type.
The Hub preserves reservations for a project's
branch across reconnects.
Cleanup checks them under the same per-repository lock as checkout validation. A move
keeps the latest effort even when another client tunes it during preparation.

The thread form selects the registered project or existing worktree.
The daemon resolves its native CLI home, including restored locations.
Machine settings use the machine login. The adapter runs outside the project with provider
variables removed. Codex reads account rate limits, Claude Code uses
the usage control request without behavioral attribution and Antigravity
reads JSON from its usage command. Unknown windows stay unknown.
No prompt, provider fallback or thread is involved.

Registration advertises harnesses without creating directories or projects.
Every project is an ordinary directory. Require a target project for remote
execution. Ignore the retired default flag when reading a catalog or backup.
Keep a false flag only in stored Hub rows for Worker rollback. Existing
project IDs, names, directories and thread bindings stay intact.
A thread has a stable ID. Each installed harness has a machine-local identity.
A thread chooses its own native account or provider ID, model, reasoning effort
and directory. Agent-created threads always start empty. A manual client fork preserves the source settings.
Creation never submits a prompt. Add the parent ID to the harness briefing
only while the child has a live collaboration route to it. Resolve
provider names only on the executing machine. Bind remote choices to the
encrypted action and the selected harness to the Hub challenge.
The daemon reports only opaque provider IDs. The Hub serializes admission
with deletion, including pending checkouts. The daemon waits for the Hub
to withdraw an unused ID before deleting local credentials. Require the
saved selection on a pending registration. Reject an unsupported record
before startup recovery. Read the encrypted catalog and backup index
without merging harnesses or moving provider IDs. Store the provider ID
on the thread.

Commit a client's successful new thread or changed harness, account or
model with the machine's `thread_defaults`, newest choice first. Keep one
selection per installed harness. No branch, credential or working directory
belongs in a default. Agent jobs, forks, imports, fresh contexts and
background activity never become defaults. Forget a removed provider's
choice. Send each daemon only its own defaults. A remote action may opt
into destination defaults when both daemons and the Hub support them.
An absent flag preserves native login for old senders and explicit
`--account` requests. Machine restore does not transfer defaults.

Changing the harness or directory starts a new native conversation at a turn
boundary. Keep the old checkpoints and source directories on that machine.
A continuation with the same harness, account, model and working location
requests a fresh context. Only send it to weftd 0.1.14 or later. Use the
normal run revision, checkout reuse, idle checks and two-phase checkpoint
commit. A model-only change still resumes the native conversation and
an effort edit uses the separate tuning action.
A fork copies a prefix. A completed segment inside a live turn, or before
another reply in that turn, ends the copy at that segment. A visible
copy never reveals its parent's native ID.
Only a verified turn boundary can supply a native checkpoint.
When Claude exits unsuccessfully during an idle handoff, the local timeline
records that the next resume must verify its native checkpoint. This check
survives eviction of the idle session. A fresh context clears it.
`weft read` returns the current and explicitly linked threads, with each
thread's native CLI IDs in timeline order. Deduplicate model-only changes.
Omit missing IDs and fork origins. Read from the committed timeline and
current session. A fresh context can opt in to earlier CLI history.
Keep the reminder in the harness briefing, outside the user's message.
The cloud catalog never receives native history or tool output.

The optional context limit follows the thread through the Hub. It never
changes the run ID. Adapters may lower a native compaction threshold at a
turn boundary. Per-reply measurements stay with the prompt's turn stats on
the daemon, separate from the daily usage index.

The client and Worker accept custom thread limits of 1 to 1,000,000 tokens.
Automatic mode follows the reported model window.

A usage request may select one project. The daemon filters both the first
retained date and daily totals by project and echoes the selection. The
client checks the scope before displaying or caching a result.

Messages have a durable identity before delivery. A queued message can
steer an active native turn without creating a false checkpoint. Confirm
steering only on a matching native receipt. If guidance is unavailable or
refused, ask the observed turn to stop and insert the message. If the CLI
cannot stop, the message waits in the queue. Only explicit Stop can force
termination. An uncertain receipt needs a decision before retry.

Codex can end a turn with an asynchronous question still open. Keep
in-turn answers on the live connection. After a top-level asynchronous
question, resume the same native thread in a fresh process at the next
safe prompt boundary. Never displace a live child, control or submission.
If a normal Codex prompt completes with no new rows or usage, pause the
queue and report the empty turn. Never replay the prompt automatically.

A submitted thread selection links the two live runs across turns.
On one machine a committed selection and its exact provisional route
already allow the selecting thread to read. Only an activated route
allows a reply or a reverse read. Recheck the scope and both revisions
after the read, including when activation races the first lookup.
Allow both sides to read and send where isolation permits. Only a
complete thread marker can create a link. Historical message and note markers remain
literal text and cannot grant access to an entire thread. A locator is
never proof of access. Neither quoted text, imported history, copied
items nor a received message creates
a link. Keep delivery records at both ends and text off the Hub.

Only a paired client can grant a cross-machine link. The encrypted Hub
record binds both machine identities, both thread revisions and a digest
of the random prompt id and exact scope. The daemons verify the scope
inside a separate directional Noise channel. The Hub never receives the
prompt id, selection, search terms or payload. Only a non-isolated target
may receive a request. Check both endpoints at use and drop routes on
disconnect. When a target is archived, atomically replace active client
selections with one-way read routes bound to the new revision of the
same run. Revoke other routes and all links on source archive, restore
or run replacement. A receipt
lookup can observe a past delivery but cannot submit another message.

Presence changes replace the machine's full set of reference routes.
Between them the Hub sends only changed grants and withdrawals to the
affected endpoints, in order on the same control socket. A lost socket
clears the set. Keep the identity of unchanged grants during an update
so an unrelated selection cannot cancel a read.

A live main turn can register a local project. The Hub advertises support
in its configuration. Reuse the client directory checks, validate the
source run and archive revision on both ends, and derive the machine from
the authenticated connection. Return a project only once it appears in
the committed configuration. An interrupted request may leave a directory
or a registered project. Retry the same path without renaming it. Keep
this protocol 11 extension optional for older Workers and daemons.

A native subagent stays inside its harness. A durable thread is a separate
conversation a person can open and continue. A live main turn may create
a local child in a registered project, optionally with its own worktree.
The new pair can collaborate after registration. Agents can
schedule a continuation directly. The Hub records only the last sequence
of each lifecycle event. A linked daemon checks the live route and revision
before accepting a wake. The instruction, sources and consumed sequences
stay local. Save the next cursor and accepted message together. A turn
started by an event cannot trigger another event wake. Archived targets
can be read through explicit references. They cannot run or receive tasks.

The Worker advertises thread deletion on the control connection. Accept
requests only from the source machine of a committed link. Capture the
exact link and connection before queueing. Wait only for a locally committed
selection to activate. Park the target writer for archive, confirm the source
turn on the same socket and recheck the original revisions before committing.
For a purge, confirm the source turn without parking the archived writer.
A parent link to an archived child retains only purge eligibility, with no
read route. Only links that were collaborative at archive time can retain
purge eligibility. Restore, revocation and run changes invalidate it.
Return a result on the same connection and never replay a lost request.

Test a selected pair in both directions and on a later turn. Reject
unselected peers, stale revisions, revoked routes and incoming requests
to an isolated machine. Check duplicate and uncertain deliveries,
disconnection, bounded notification chains, and creation failure before
registration. Check that quoted or partial markers grant no access.

The daemon prepares a private snapshot and any requested checkout before
registering a new thread with the Hub. Registration is idempotent by thread
ID and restricted to the same machine, source run and registered project.
The generated title stays on the daemon. A fresh Hub configuration must
confirm the target. Commit the parent ID locally and acknowledge registration
without starting a model. Only a separate message starts work. Persist the
approved directory identity and check it again before the first peer
delivery, including after restart. A failed registration check requires
the user to start the thread manually. Protocol 11
keeps the remote action fields for stored receipts. New requests must leave
the initial instruction empty and the reference flag unset.
After a creation attempt expires, reconciliation can only find an
existing registration or retire its ID. Only a confirmed retirement releases
the prepared checkout. For a new worktree, link missing skill directories
individually. Keep a private record of generated links for safe cleanup.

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

Protocol 11 clients can still send retired requests. Reject them with a
failed reply and the original request ID. After validating the store,
drop the two recognized note tables together. New stores and staging
databases omit them. Discard only note drafts when recovering device
edits. Skip the old Revision entry on v3 import. Keep the reserved
receipt count at zero. A receipt covering deleted revisions cannot
verify an existing installation. Use a fresh backup or a full restore.

Keep the default agent reader index-only. Protocol 11 supports optional
Index and Messages operations on the authenticated thread route. Both
daemons must support Messages (0.1.35 or later) for an explicit remote
text read. Reject the retired Read operation. The client transport and
version 3 backup format are unchanged.

For Messages, require the selecting thread's committed client prompt,
its exact whole-thread scope and both live revisions. Both daemons
require activation for collaboration. Only an archived target may
serve a read-only selection. Never accept a reverse or child grant
alone. Only the target of the grant supplies text.
Read top-level user and agent prose in bounded pages from one database
snapshot, excluding scheduled instructions and routed inputs. Recheck
the grant on both ends before returning. A paging cursor only locates
text inside the already authorized thread. Prefer an active explicit
mention over a second selection awaiting activation. Share the text
reader's bounded windows for rows above 64 KiB. Stamp subsequent
writes in the existing text revision table. Older rows need no
backfill. A partial cursor must match the original message version.

The client saves the collaboration decision with each outgoing reference.
Archived reads require the original scoped route, even on one machine.
A rewind records revocations in the same transaction as the cut. The
daemon suppresses both directions until the Hub acknowledges retirement
and replays unacknowledged revocations after a disconnect. Event watches
retain the exact grant. A new link cannot awaken an old watch.

Claude extension replies may set `partial` when the CLI or the filesystem
cannot list all extensions. Keep available files visible, offer a
retry and cache only complete replies. Search project extensions from
the working directory up to its checkout, or only in that directory
outside a checkout. An optional `user_invocable` flag keeps model-only
Claude skills in the inventory and out of slash completions. Announced
command aliases can carry an optional `alias_of` spelling so the same
visibility decision applies to each alias. Extensions can list alternate
folder names and symlink spellings in `aliases` for the same check,
without adding rows to the inventory. Only merge announcements with a
complete Claude inventory.

The optional `NextWake.paused` distinguishes a paused schedule from a
subscription waiting on an event. An absent time alone cannot tell them apart.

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
project and the selected sessions, without provider credentials. Large
threads can span ordered, bounded records. Validate identity, sequence,
ordinal continuity, references and completeness before publication. Keep
the 128 MiB record and 8 GiB per-machine expansion limits. The receiving
daemon stages the directory beside its destination, journals publication and
commits one receipt with the session rows. A client checks the receipt and
directory identities before registering the index, including on retry. If
publication succeeds but the database commit fails, preserve the published
tree beside the destination for recovery. Never recursively delete a published
tree during rollback.

An installation receipt covers the original transcript prefix and the
attachment bytes. Project registration carries the destination presets as
signed references. Verify the destination CLI and environment. A project copy
uses the destination account and never installs providers. Full backups keep
thread provider IDs, machine profiles, withdrawn prompt keys and saved
exchanges.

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

To refresh both README diagrams, open `docs/design/architecture.html`
at 1200 × 520 CSS pixels and capture at 2× density. Save the default view
as `architecture.png` and the `?lang=zh-CN` view as `architecture.zh-CN.png`
beside the source.

## Cloud Hub

The `cf` CLI and Cloudflare Vite plugin build one Worker from
`relay/cloudflare.config.ts`. Use `npm run hub -- check my-weft` in
`relay` to verify the bundle without a login. The cloud deployment serves the relay paths alongside
a TLS control socket at `/<prefix>/weft/v1`. The Hub owns the encrypted index.
Device authorization comes from the live Hub connection. Cached lists
remain readable offline. See [setup](setup.md) for private bindings.

The Hub syncs sidebar order across clients. Reorders must include every ID
in scope exactly once. Machines share one order and projects belong to a
single machine. With the `global_pins` feature, `order_all_pins` covers all
unarchived pins. Commit the affected machines together. Each machine keeps
only its own IDs in `pin_order`. Optional `pin_ranks` give the leading entries
their positions across machines, highest first. A machine-only reorder
changes which threads occupy its positions. New pins take the highest rank.
Unranked pins follow in machine order, then saved thread order, with creation
time and ID as the fallback. Replies never change ranks. A Worker rollback
can shorten the order without updating ranks. Ignore excess positions after
validating the full rank list.

Project threads follow the latest activity of each family. Keep forks under
their parents and sort siblings by the latest activity in their own branches.

Full backups include the complete order on each machine in `SpaceIndex.pin_order`.
Validate it against that machine's active pins on restore. Cross-machine
ranks stay in the Hub. Project copies never replace a machine's order.

The optional thread `unread_mark` is a manual reminder. The Hub assigns it
a fresh identifier. An explicit visit or menu action clears just the
observed identifier. Keep this separate from notification tickets and
automatic read receipts, so an open pane cannot consume a new reminder.

The composer distinguishes `@{machine:ID}` from `@{THREAD_ID}`. Only a
thread marker participates in linking. Machine markers travel as prompt
text with the stable ID, without a display name or any route credentials.
The agent can check the ID against `weft machines`. Remote commands still
require a live route between paired, non-isolated machines.

Antigravity reports model-specific thinking levels on the encrypted
daemon status stream. The ACP adapter reads the current model's select
options after model selection and confirms any requested level before
prompting. Do not infer levels from the CLI's print-mode flags or set a
global preference. The Hub stores only the explicit thread selection.

An Antigravity plan is a single native `/plan` prompt. Keep the command
first and retain the next ordinary turn's briefing. A per-process
`AGY_CLI_AUTO_COMPACT_OVERRIDE` requests an earlier threshold once the
model window is known. The CLI decides when to compact.

Antigravity can send a named `ask_question` tool and an ACP form for the
same call. Show the form once. An optional `Question.other_index` associates
a choice with its optional free-text field. Keep both answers in the same
wire positions, including the original JSON array for multiple choices.
Older clients can still show separate fields. No protocol bump is needed.

### Game sync

The optional `game_progress` feature provides one encrypted checkpoint
per game outside the catalog. The last accepted entry in the ordered
index is authoritative across senders. Only an existing recipient can
advance the revision. The optional `waiting` field of `game_state` lists
game slots awaiting re-encryption for this client. Keep local edits
until a recipient shares the checkpoint. Bind the envelope to the Hub,
game and previous revision. Check the sender and full audience. Replace
older entries for that game atomically on a successful write.

Keep one last accepted revision ID per paired writer on the current
checkpoint. Return only the caller's ID in `GameSave.accepted`. This
resolves a lost reply even if another device has since played several
moves. Drop departed writers from this list on the next save.

Keep a local receipt of the revision, content digest and audience. Adopt
a verified remote checkpoint automatically when the local copy is clean.
Recheck the profile, local data, receipt and revision before applying it.
Preserve a running game and pending local edits. Ask which copy to keep
only if both changed. Retain the latest signed revision while there is
an authorized recipient, even if its author leaves. Rewrap unchanged
progress when membership changes.

Both computer and two-player games use the same encrypted checkpoint.
Store `local` as the opponent for Dots and Boxes and the level for
Paper Soccer and Sprouts. Reconstruct the active player by replaying
legal moves from the saved starting side. Neither player is bound to
a device. Do not merge a human move as a computer reply.

Protocol 11 clients opt into `pass_play` only when advertised by the
Hub. A new client omits `paper`, so an older Hub cannot accept an
incompatible save. The Hub marks every new Soccer or Sprouts checkpoint
from such clients with the capability regardless of mode. Clients that
only send `paper` can still access earlier checkpoints. They see newer
ones as pending and cannot read or replace them.
Soccer records each destination separately,
including rebounds. Sprouts records the new dot's offset followed by
the sampled path on a finite eight-neighbor mesh. The client only lists,
reads and writes checkpoints. The Hub still validates the separate
table requests from earlier clients until their games expire. They
are outside the checkpoint history.

### Shared inbox

Protocol 11 clients use the optional `sharing` welcome flag on an
authenticated client connection. The live Hub supplies the enrolled
client keys and checks the exact set both at admission and at publication.
Use a new random 256-bit content key and ephemeral X25519 key pair per
message. Wrap the key for each recipient with HKDF-SHA256 and AES-GCM.
Bind the Hub, message, signer, ephemeral key and recipient to each wrap.
Sign the envelope with the device Ed25519 key. Use separate AES-GCM
nonces for the encrypted description and each ordered 1 MiB part. The
description authenticates the file digest, length and suggested name.

Keep the inbox separate from the catalog and machine backups. The Hub
stores up to 32 messages and 80 file parts. A pending upload reserves
capacity for 15 minutes. Commit its last part and publish the message
atomically. Only original recipients still registered can read or delete
a message. Refresh open inboxes after a change. Fetch raster images up to
4 MiB near the viewport and other files only on request. Preview and save
use the same authenticated download. Keep previews in memory and release
their object URLs when the view closes. No daemon participates.

## Session sync

Clients encrypt pending stashes with their attachment bytes before clearing
the matching draft. Sync by immutable key to the owning daemon. The daemon
lists short previews, retains upload references and serializes each pop
against an empty draft revision. Retire the key and write the shared draft
together. A retry cannot restore a consumed entry. Stashes stay outside
transcript copies, native prompts and archives.
Opening the stash list or the reference picker sends no prompt.

The daemon keeps each draft, its attachment references and its revision
in one small row. Typing never rewrites the queue. Sending or recalling a
prompt updates both records in the same transaction.
A live goal command keeps the draft until the daemon saves its receipt.
That transaction clears only the revision sent with the command. Typing
a new draft while waiting is safe. A draft commit returns its revision
and attachments to the exact subscription that wrote it. Other
subscriptions, conflicts and reconnects receive the complete text. A
missing local revision requires a fresh snapshot.
Keep the outstanding revision, without its text, across a disconnect.
Only a rejection for that revision can retire it before a snapshot.

A client can ask for previews of up to 64 recent threads. Once Noise
authenticates the daemon, this read alone may follow the encrypted
hello without an extra round trip. The daemon verifies hello before
dispatch and the client still requires welcome before accepting data,
opening a stream or sending any commands. Each machine checks the run,
access and archive revision. Divide 32 KiB among the requested threads,
from 512 bytes to 4 KiB each. A complete prompt or dispatch can use up
to 1.5 KiB even when the share is smaller.
Sealed previews are scoped to the owner's run and archive revision.
They neither open a subscription nor advance
the read position or the history cursor. A partial SQLite index finds
the last six eligible messages. The outline stores an excerpt only for
replies over 64 KiB. Additional messages share the first 2 KiB of the
budget. The newest message can use the whole allowance, up to 7 KiB on a
live stream. Never truncate a user prompt. When a reader switches quickly
between idle threads, defer opening a live stream. Running turns, open
questions and pending work take priority.

A connection shares 24 KiB of in-flight live updates,
charged in 256-byte units so small control frames can travel together.

A client opens from its last complete version. An idle read needs no
write transaction. Before recovery or the first transcript change, the
daemon reserves versions. It uses WAL with `synchronous=FULL` for
reservations, draft edits, receipts and other committed changes. Only
flushes of unfinished streamed text can use `NORMAL`. The writer signals
a separate connection at SQLite's 1,000-page checkpoint threshold. A
passive checkpoint can copy a large backlog to the database without
holding up the next prompt or changing the commit durability. Recovered rows
commit before the Hub receives their completion status.
A cursor beyond the issued range or a replay that cannot reconstruct the
reported rows invalidates the matching local snapshot and partial replay.
A rewind can leave the last row below a valid cursor. Windows adopt a
repaired cache revision on a fresh read or validated open. Earlier
encryption jobs cannot write into the repaired snapshot.

A fork reserves its prefix before accepting another write. Until the
copy reaches a row, a change or removal first saves its original value
in the unpublished destination, with the same reference and tool filtering
as an ordinary copy. Page transactions can then release the WAL between
batches. Native imports use the same page budget and commit their CLI
ownership with the last page. Discard incomplete targets before opening
the database to readers.

For a client fork or import, commit the Hub request ID, destination and
local enrollment with the new thread. Replay these receipts on reconnect.
The Hub lists a successful destination or explicitly rejects an expired
request. A rejection can discard only an exact, still unlisted receipt
from this enrollment. A configuration listing the thread retires the
receipt in writer order. Agent proposals have their own registration.

Large rewinds and purges keep a durable boundary. Hide the thread while
removing the suffix in batches. Retire prompt IDs in the same transaction
as their rows. Finish pending removals on startup before accepting reads,
collecting uploads or running scheduled work.

Track attachment paths by thread and position, including drafts and
queues. Each purge page releases just its own paths. A separate worker
checks the file identifier across all live holders before unlinking a
managed upload. Reserve it against a concurrent paste while the file
system is busy. Verify the projection and its triggers on startup. Rebuild
incomplete definitions before resuming an interrupted purge. Unreadable
references suspend file cleanup. Only prompts with attachments and rows
of unknown ownership need a body check. Updating streamed prose must
never parse the previous body to look for uploads.

Readers and writers share a rolling window of 512 recent positions.
Keep the last prompt, open operations, unanswered questions and pending
receipts even when they fall outside it. A move beyond that window uses
absolute positions and stable IDs from the same SQLite snapshot. Check
receipts on disk before accepting retries. Forks and rewinds restore
the checkpoint and any questions whose answers cross the cut.
The daemon reads a small outline before fetching large payloads.
A new store creates its tables and indexes in one transaction. On reopen,
check the schema and reject unfinished indexes before recovery or upload
cleanup. A write updates the outline and usage measurements together
with the message.
The same transaction marks rows that can contribute a handover, an edit,
a review comment or a recalled prompt. A panel asks for just its own
older entries by ordinal. It never needs a complete transcript or sends
old tool output. The encrypted scrollback cache binds a page to its owner,
thread, run, version, length and cursor.
When a new reader needs more than 96 rows or a
page of history, it first gets a recent preview from the same snapshot.
The client requests a bounded suffix by including the first retained
ordinal in the open request. The daemon returns the latest rows and
the version covered by that snapshot. Reconnecting asks for changes to
the retained range. If the difference is large the daemon can replace
the range in one reply. Older pages are read separately by position or
message ID. They cannot advance the live cursor, acknowledge delivery or
change the thread's read status. Keep ordinals absolute across pages,
forks and rewinds. The client persists only contiguous, validated ranges.
For exceptionally large prose, send a marked excerpt and offer the
original text in bounded UTF-8 pages. Check the thread, ordinal, message
ID and version for each page. An excerpt cannot acknowledge a completed
reply or be written back as its source.

Protocol 11 carries each Noise packet in one binary WebSocket message.
Only relay coordination and Hub control use text on the outer connection.
Both ends bind the handshake to `weft relay 2`, the room and the node.
Authenticate packets in order before joining pieces into a JSON frame.
Require every non-final text piece to be exactly 60,000 bytes. This
bounds the fragment count as well as the payload. A direct client
command is at most 2 MiB plus 4 KiB of framing. Larger archive indexes
must pass the separate 16 MiB multipart check.
Flag 4 carries a complete block. Its JSON header ends at the first line
feed. In a daemon reply, the `chunk` header precedes up to 60 KiB of raw
DEFLATE. A client can opt into raw file blocks with `read_file.binary`.
For files of at least 512 KiB, send PDFs, compressed images, MP4 and WebM
directly. Sample other binary formats on the blocking reader and keep
DEFLATE for compressible content, including text. The daemon sends up to
60 KiB per block on the request lane with `file_size` set to the total length.
PDFs use the open connection to avoid a second handshake for small files. The final raw block
sets `last`. A normal file reply follows with metadata, SHA-256 and no
inline data. Verify the length and digest before using or caching bytes.
Without opt-in, or on a peer without block support, keep the inline reply.
Client uploads, command parts and archive writes use a header of
at most 8 KiB followed by up to 52 KiB of raw bytes. Accept these three
operations only as blocks. Only an empty attachment can have no payload.
Reject a misplaced block before delivery. The relay enforces the
65,535-byte Noise limit without opening the packet.

The native shell owns a reader and a bounded writer per socket. Its ordered
Tauri channel delivers binary packets as array buffers and waits for
receipts after two batches. On Android the outgoing IPC call uses base64
locally. While a mobile WebView is idle, the native writer can send up to
ten WebSocket control pings at 30-second intervals. These frames end at
the transport peer and never confirm Hub or daemon liveness. Waking
reuses a pending connection and checks an open one with a single
application ping. Give the peer four seconds of active time to respond,
including when a delayed timer runs before the visibility event.
A suspended response timer grants at most one further probe. New
connections still require the usual signed or Noise handshake. Reloading
the WebView drops all connections, including any still opening.

A separate lane carries each stream's drafts, queue and attention. Bulk transfers start with four credits per
connection and adapt up to sixteen using block size and measured delay.
Acknowledge even discarded blocks in order. Sample groups of ACKs to
smooth jitter and forget the old rate after twenty seconds of inactivity.
A raw DEFLATE block covers up to 384 KiB of input. Live events and control
messages can pass between blocks. A subscriber combines consecutive row
updates already queued in order into a single frame. It never waits for a
batch or crosses a rewind. See `server/window.rs` and `lib/history.ts`.

Read local files in slices of up to 512 KiB and pass views into the
current slice to the sender. A dedicated upload starts at 32 KiB and adjusts to acknowledgement
spacing and round-trip time, up to 24 parts of 52 KiB. Recent input
limits new writes to a 96 KiB outstanding budget. On the live connection
each lane admits up to eight parts, with 48 KiB for files during input.
Bound the local socket queue separately. Desktop saves use only a path
chosen by the native picker. Publish a complete temporary file in that
directory before replacing an existing destination.

From `app`, run `node tests/uplink-bench.js [synthetic-jpeg]` to compare
cold and warm writes, messages and Stop on a shared virtual FIFO with
20 or 500 ms RTT and a drop from 20 to 2 Mbps. The 1 ms scenarios model
a gigabit link and an uncapped queue. They exclude CPU and disk costs.
From `relay`, run
`node --test tests/*.mjs` to check grants and thread settings.

In the other direction, upload long commands as acknowledged parts.
Keep text, answers and archive indexes in separate ordered lanes.
Only the archive lane may carry a serialized transfer index. Check the
decoded size and operation before routing it as a normal machine request.
File data uses its own upload path. Discard partial requests on disconnect.
Bound both outstanding bytes and part count. Pause bulk writes when
the local socket backs up and reserve capacity briefly after user input.
Keep answer receipts on the connection even when the transcript is evicted.

Use a second authenticated connection only for video reads, large attachments,
backups and project transfers. Its requests and receipts never enter the
live subscription. Keep at most one such connection per machine and
client window. Close it on loss of the primary connection or after a
short idle period. A failed transfer must never replay a mutation.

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

## Testing and release

Run `npm test` in `app` to exercise the transport with a simulated
native bridge. Run `cargo test --locked -p weft-app` for
the native transport and `cargo test --locked -p weft-common -p weftd`
for the relay protocol and daemon.
Check empty and stale completions, composition and wrapped Vim movement.
Test a stash with interrupted uploads, a failed write, a concurrent draft
and a reload. Verify read-only archive references and directional isolation.
Check agent creation, manual forking and scheduling. Restart the sender after
a completion. Verify one delivery and no replay across archive revisions.
Test with synthetic history and an isolated profile. Measure the first
correct text separately from remote confirmation. Report link delay per
direction, throughput and cache state. Check rapid switching, suspended
connections, rewinds and simultaneous live and bulk traffic.

Release only after CI passes on the squashed master commit. Choose a
strictly higher version and an unused tag. The workflow verifies the signed
packages before it pushes master and the new tag together. It publishes
only a complete draft. If publication stops, rerun the failed publish job
with the original artifacts. Never mix builds or move an existing tag.

Verify the public manifest and package signatures before updating any machine.

Client version checks read the public manifest independently of the
Worker cache. Pin the selected version throughout download and installation.
Keep Android's private update cache separate from document exports. Test
stale Hub suggestions, skipped releases, an edit during a download and a
denied installation permission. Check that server updates remain separate.

## Interactive HTML

Keep user code out of the WebView's JavaScript context. The file viewer
starts a dedicated worker on explicit request. Its bundled WebAssembly
interpreter runs inline code against an in-memory DOM with a memory cap
and execution deadlines. The worker receives the file and limited input
events, never a session or a native handle. Treat its output as untrusted.
Send a sanitized tree over a private channel to an opaque frame.
Only the bundled renderer may run there. Keep its SHA-256 in sync with
the frame and Tauri policies. Disallow remote resources and navigation,
and terminate on teardown. Never grant both same-origin
and script privileges to a document frame.

## UI style

The workbench uses warm paper, deep ink and muted thread colours. Each
project has a woven mark derived from its ID. Indent thread titles below it.
Use the same message shape for every thread and set its colour from the
random slot in the Hub. Keep activity marks separate from the title.
Use alignment and paper colour to distinguish messages. Keep open files in visible tabs. A split
changes their arrangement without remounting the readers. Give neighbours
a shared edge or space, and reserve a fine outline for surfaces that
need separation. Use curves at a turn of a
thread and let crossings show through. Under `prefers-reduced-motion`
the same hierarchy must remain clear without movement.

Code, commands, paths, branches and model ids are set in
[JetBrains Mono](https://www.jetbrains.com/lp/mono/) (OFL-1.1), which ships
with the app so they look the same on every device, without ligatures.

The layout stores a split tree separately from the ordered list of threads.
Each divider belongs to one split. Render the visible leaves as siblings
so a change of geometry keeps mounted readers. At smaller sizes, fit the
largest subset containing the active thread and keep the full tree for
when the window grows. Use one toolbar for project and thread actions. Keep a title on each
visible split and apply thread actions to the focused pane.

The logo uses four distinct ribbon colours, including the desktop and
mobile sources in `docs/design`. Keep Windows icon corners transparent.
For the macOS ICNS use the white `logo-app.svg` on a `-25 -25 150 150`
viewBox with a 27-unit corner radius on the background. Keep the menu
bar mark within 16 pt of the 22 pt template.

Use phone navigation in narrow windows and on touch screens up to 540 px
high. In landscape put the controls beside short drafts. Keep initial
loading inside the reading area and subsequent sync in the header. Animate
a preview from a visible source only when motion is enabled.

Give each user prompt one fixed-height row on the turn rail. Scroll the
rail independently and mount only nearby ticks. Keep the preview anchored
to its ordinal when older history arrives. Jump directly across long replies.
Keep one stack for the current turn's tool calls, including commands,
searches and reads. Show the newest active tool. Between calls, keep the
stack with the running shuttle. Show up to five layers and then the total.
Show the compact breakdown once the turn settles. Keep steps with details
available throughout. Count each subagent separately.

Draw icons on the 20-unit grid in `lib/icons.ts`. Give each file type a
recognizable silhouette at 16 px. Let a second strand carry colour across
it. Map names, extensions and code fences in `lib/filetypes.ts` so a file
keeps the same mark in the tree, tabs, composer and replies. Preserve
the outline in forced colours. White pointers have crisp ink
outlines so they remain visible over both paper and dark pictures.
Touch and forced colours keep the platform pointers.

## Cross-machine agent requests

Protocol 11 uses a separate control flow. The local reader checks the
run ticket and the main process token and turn label on the session writer.
The source requests one short-lived route on its signed control socket.
The Worker resolves catalog selectors, checks both live control connections
and binds the source thread, run and archive revision. The Hub issues a
single-use route for each project listing, creation or command on
non-isolated peers. No manual approval or persistent command grant is
involved. Isolation requested at invitation time is enforced on first
registration even if the approving device omits the flag.

A job owns one Noise connection with a distinct key derivation. Admit
one request per ticket and retire the route on completion, cancellation,
disconnect or timeout. No message on a reference tunnel can invoke it.
Bound concurrency and both output streams. The source writer checks the
live turn before dispatch, at start and on completion. Keep command jobs
in memory until completion or cancellation. Return the result to the
caller without writing a transcript row. Project listings and thread
creation keep their progress and receipts. Remote creation stages a new private
snapshot and registers its fresh ID only against a live ticket claimed by the destination.
The target supplies its own harness. Never copy credentials, an inherited
checkout, reply permissions or a native session to the new machine.

The target checks the canonical directory identity before routing and
again inside the supervisor after changing directory. Both endpoints
validate the private payload against its blinded digest. Derive the per-job PSK
from the directional machine secret, request ID and challenge. A failed
handshake can retry once. After posting the request, never redial it.
The target must claim the challenge over its control connection before
starting work. The Hub serializes that claim with withdrawals and
rejects a second claim. A missing confirmation fails closed.

Read both output pipes concurrently into bounded buffers. Only the final
result crosses the tunnel. Heartbeats run every five seconds and twenty
seconds of silence closes the job. On Unix the supervisor watches a
control pipe and kills the process group on EOF. On Windows join a
kill-on-close Job Object before sending the arguments. A creation waiting
for registration loses its launch permission when the job ends. A prompt
already committed stays in history.

Run `npm test` in `relay` for grant and route checks. For a local exercise,
use a throwaway Worker with private storage and release polling disabled.
Pair a fresh browser profile and two loopback daemons with separate homes,
data directories, ports and test CLI stubs. Block external destinations.
Check direct execution, isolation, cancellation during a process tree and
loss of the target after a counted write. Verify the counter after restart.
Test a narrow touch viewport and keyboard cancellation. To measure
latency, delay both directions of every Worker connection and time
directory inspection and execution separately. Never use personal device profiles for these tests.
