# Network and security

Weft gives one person remote access to machines they control. Pair only
devices you trust with a shell on every connected machine. Use a separate
low-privilege OS account for the daemon, protect its data directory and
keep an independent way to administer the host.

## Devices and trust

One Cloudflare Worker serves the Hub and the relay on a custom domain.
The random path prefix and its host-specific WAF rule reduce unsolicited
traffic. A URL can appear in a log. Access always requires device proof.
The Worker controls which device keys a daemon accepts and distributes
the public keys for encrypted connections. Protect control of the
Cloudflare account, Worker code and deployment credentials accordingly.

When a paired device reconnects to a new hostname, it sends a signed
random challenge before releasing any credential. The Worker proves
knowledge of both stored credential digests for the signer with an HMAC
over its configured domain, the existing path and the challenge. A
different Hub or a forwarded proof for another host cannot change the
saved address. The candidate host sees the path and public signing key.
Only enter a hostname you control.
Public requests can consume Cloudflare quota.

- **First client.** A single-use bootstrap invitation establishes the sole
  trusted client. Keep that device safe. Transfer trust before uninstalling
  it. The receiving client must sign acceptance within five minutes.
  Loss of the trusted private key requires a new Hub and recovery.
- **Enrollment.** Only a paired client can invite a client or machine.
  The new device enters the domain separately. Invitations expire after
  ten minutes. Compare the six digits on both screens. The trusted client
  signs a decision bound to the pending device, role, Hub and expiry.
  The comparison code alone cannot enroll a device.
- **Management.** Only the trusted client can revoke peers, set machine
  isolation or start a handoff. Revocation shuts down the affected access
  and invalidates unused invitations. It cannot erase offline copies.
- **Proof.** Every control socket at `/<prefix>/weft/v1` has a fresh,
  single-use challenge. The device signs the nonce and exact opening
  request with Ed25519. The Hub checks the signature, deadline and token
  against the enrolled identity. A copied token alone cannot open a
  connection or replace a device key. Revoke a lost device promptly.

## What each component can see

| Location | Data and protection |
| --- | --- |
| Hub | Device public keys, credential hashes, machine and project paths, harness IDs and opaque machine provider IDs, last account, model and effort selections per machine and harness, user-set context limits, thread index, user-set titles, status and unread state. The Worker processes this metadata over TLS. Durable Object records are sealed with AES-GCM under the deployment key. Protect the Cloudflare account and Worker secrets. |
| Relay | Endpoint addresses, room identifiers, timing and traffic sizes. The live Hub authorizes socket upgrades. Each client and machine authenticate their peer with enrolled Noise keys. Session data crosses the relay as ciphertext. |
| Daemon | Weft transcripts, file changes, drafts, synchronized stashes, questions, uploads, local files and native CLI data. Protect these with OS permissions and disk encryption. Provider keys and preset environments are encrypted separately with a key in the data directory. Someone with the complete directory can recover them. |
| Client | Pairing credentials, cached index and conversation pages, file and directory data, local drafts, pending stashes including their files and pending sends use a non-exportable device encryption key. Layout preferences and bookkeeping such as IDs, sizes and timestamps may be visible locally. Software running as the device user may still use the key. |

The Worker checks the public Weft release manifest on GitHub. Its request
uses a fixed URL and includes no device, project or thread data. For a
given Worker version, clients share the result for 24 hours. A failed
check can retry after an hour.

Opening General settings or checking for updates on the pairing screen
also asks GitHub directly for the public version, without Hub credentials
or workspace data. The Hub cannot choose a download host. Only an explicit
update action downloads a package. Windows and macOS verify the signed
filename and version for the selected platform. Android verifies the signed
checksum manifest, its version and the exact APK digest before granting
the system installer read access to that package. Each digest has its
own URI. A later download cannot replace a different package behind
an existing grant. Android still requires
permission to install from Weft and confirms the installation.

Video reads, large attachments and archives can open a second tunnel to the same
machine. The Hub authorizes it separately. It uses the same device
identity, a fresh Noise handshake and independent request IDs. Losing the
main connection also closes the transfer tunnel.

Clearing the cache removes replaceable copies. Pending work, pairing and
backups have separate lifetimes. Unpairing or reinstalling does not recall
files saved outside Weft. Keep the recovery key of each important backup
before removing the original installation.

When a thread is restored on another machine, the client can check the
opaque IDs of previously posted messages against the current owner's
receipts. This check sends no text or attachments. A retry on the new
machine requires your confirmation.

When you request account limits, the selected machine runs the CLI with
its native login. The CLI may contact its account service. Weft returns
only quota labels, remaining values, window lengths and reset times
through the encrypted client tunnel. It does not copy login credentials,
account identifiers, raw output or quota history into the Hub.

## Games on paired clients

Paired clients automatically share one checkpoint per game, including
settings. A client verifies the signature and replays the save before
adopting it. The sender encrypts it for the current clients. The Hub sees
the game, device keys, revision, time and ciphertext size. A client with
access must sync again after enrollment to include the new device.
Until then, the new client learns which games are waiting for a save.
It receives no metadata about the writer, revision or contents.
For each game the Hub tracks the last accepted revision ID per writer
to confirm interrupted uploads. Only the writer sees its acknowledgement.
No earlier game content is needed for this check.
Removing a signer blocks that device immediately. Remaining recipients
can still read the last checkpoint signed before removal. They encrypt
it for the current group on the next sync. Revocation cannot recall
downloaded copies. Game saves stay out of machine backups.

Both players take turns on one device. The moves, including drawn paths,
travel in the encrypted checkpoint. Earlier clients can still request
a separate live table under protocol 11. The Hub sees those tables'
seats, rules and moves to validate turns and seals them at rest. Only
paired clients can see a table. Machines have no game access.

## Shared inbox

Only items you send from **Shared** enter the inbox. The Hub sees the
sender and recipient keys, timing and ciphertext sizes. Message text,
file names and file bytes are encrypted on the sending client. The Hub
is trusted to distribute the correct enrolled public keys. Keep control
of the Worker and revoke lost devices promptly.

Every client paired when you send can retrieve the item while authorized,
including devices that were offline. Later enrollments receive future
items only. Machines have no inbox access. Removing an item deletes its
stored copy for everyone. Revocation and deletion cannot recall saved
copies or protect old ciphertext if a recipient key is compromised.
Shared items are outside machine backups. Save important files separately.

## Machine boundaries

Isolation blocks Weft project transfer and provider forwarding in both
directions. An isolated machine can initiate a reference or a message
to an ordinary machine. Other machines cannot reference it or send it
messages. A thread selection can transmit text to its destination.
Isolation leaves client access, backups and
local harnesses available. Use OS users, containers or virtual machines,
separate home directories and network controls for mutually untrusted
workloads. Avoid sharing credentials, SSH agents or control sockets.

An optional provider route has one exit machine. The source daemon gives
the harness a private loopback URL. An authenticated tunnel carries the
request to a configured provider on that exit. The exit sees the complete
request, including authorization, and the response. Choose it accordingly.
The exit cannot use its forwarding grant to open a session connection.
Only an authorized route can retry a temporary connection failure. Once
the exit might have received a request, Weft will not replay it. Check
the provider's usage before manually repeating an uncertain request.

## Agent and file access

- Agents and terminals can perform operations allowed by the daemon's OS
  account, including outside a project. Normal execution may run without
  per-command approval. Inspect projects before granting access. A
  read-only viewer cannot constrain a CLI or language server. An enabled
  language server may execute build scripts.
- Selecting a whole thread with `@` allows the two live threads to
  list native CLI session IDs and send across turns. The selecting
  thread can look up a local index when its saved prompt and route
  agree. Reverse access and sending wait for activation. Older passage
  and note markers are inert. With `weft read ID --messages`, a user
  mention also permits the selecting thread to fetch the remote thread's
  user and agent text, including past and future messages while linked.
  This includes existing valid mentions. Text may contain sensitive
  information and can enter the reading agent's model context. Reverse
  or child links alone do not grant this access. The reader excludes
  tool records, reasoning, attachments, scheduled instructions, routed
  inputs and drafts. Local CLI files remain accessible under the daemon
  account's OS permissions. Isolation still applies
  separately in each direction. The Hub stores encrypted routes, revision
  IDs and opaque scope digests. The source daemon resolves content over
  authenticated Noise. Provisional selections expire after ten minutes.
  Archiving the target of an active user selection ends collaboration.
  The original sender keeps read access to that same run at its new archive
  revision. Archiving the source, restoring either end, switching runs or
  revoking the issuing device invalidates the link. A locator, quote or incoming message carries
  no device administration rights.
- A live agent can list registered projects and start threads on paired,
  non-isolated machines. The destination checks its directory and claims a
  single-use ticket. Creation alone runs no model. A subsequent
  message can run tools as the destination user.
  A live turn can also run `weft exec` directly between these machines
  with an explicit destination project.
- A live main turn can create a directory and register it as a project
  on its own machine without a confirmation dialog. The daemon uses its
  OS account. The Hub receives the name and path. This command cannot
  change an existing project.
- An agent can create an empty local thread and schedule a future turn
  without a confirmation dialog. Linked agents can delegate work. Inspect
  and cancel pending continuations in the thread. Disconnects suspend
  delivery. A restore never runs old work. An archived thread remains
  available for explicit read references only.
- A live main turn may archive a child it created or a thread the user
  explicitly mentioned from this thread. Only an explicit `--purge` can
  permanently delete an already archived target linked while live. A new
  mention of an archive remains read-only. The Hub checks the
  direction, both revisions and the current link again before committing.
  An archived child grants no access to its contents through the parent link.
- A main turn may move only its own thread to a registered local project
  or an existing branch under that repository's `.weft/worktrees`.
  Discovery and reuse never create a checkout or install links.
  Files-only transfers check a linked source against its registered
  project. For plain folders from older installations the local operator
  can confirm the exact path and directory identity with the daemon stopped.
  This updates only the local receipt and never grants another machine access.
  Automatic checkout removal requires Weft's private creation inventory.
  The machine remembers private CLI paths relative to the repository
  while a grouped checkout still exists, so removing it does not expose
  those paths in a later Git export.
  A restore assigns distinct local checkout names if two branches produce
  the same directory name. The receiver still chooses the destination.
  After Git reuse, project import or machine recovery, the Hub withholds
  purge commands from daemons older than 0.1.33 because they cannot
  distinguish manual checkouts, including those in a previous run.
  Rejections of pending registrations remain separate so older daemons
  can finish a failed creation without receiving historical deletions.
- New managed Git worktrees may link individual missing project skills
  under `.agents/skills` and `.claude/skills`. Edits through those links
  change files in the project. Existing checkout entries take priority.
- Tool cards retain a short description. Diffs, permission details,
  questions, agent replies, stored transcripts and native histories can
  contain sensitive data. Review these before sharing or exporting.
- Opening raw harness settings sends the selected settings file over the
  encrypted connection. It can contain credentials or commands. Saving
  checks the version, format and file type, then replaces the file
  atomically. Close the editor when done. The MCP overview shows names
  and a program or host, omitting arguments, headers and environment values.

## Client archives

A thread copy leaves the original in place. An existing project receives
one conversation with its related records and attachments. Its files and
Git review state stay in place. A new directory also receives eligible
project files and associated checkouts. Neither mode transfers account
credentials. Check the destination and any pending work before resuming.

A full backup is an encrypted version 3 `.weft` file saved on the client. The client
retains five local copies. Each uses a fresh random AES-256-GCM key
protected by the device key. The header, chunk positions, final length
and index are authenticated. A separate recovery key opens **one backup**.
Store it apart from the file. It grants no Hub management rights.

The v3 envelope can hold a transcript split across several records.
Restore those backups with a matching protocol 11 daemon. It checks record
order, identity, lengths and completeness before installation. Review
the [size limits](limits.md#storage-transfer-and-removal) before relying
on a backup.

| Scope | Full backup | Project transfer |
| --- | --- | --- |
| Index | Per-machine projects and order, presets, threads and their archive state | Selected project and mapped thread entries |
| Conversation | Weft history, runs, synchronized drafts, queues and paused schedules, saved exchanges, referenced attachments and available native records | Selected threads and related material when history is included |
| Workspace | Eligible project files and associated worktrees, Git data where safe | Selected directories and associated worktrees within the transfer |
| Providers | Machine provider configuration including keys, and used preset environments with known login variables removed | Destination CLI account only. No source provider ID or key |
| Device trust | Pair again separately | Unchanged |

The Claude memory panel reads the user-level `autoMemoryDirectory`
when it is absolute or starts with `~/`. Project settings can turn
memory off but cannot redirect the panel to another directory.

Antigravity reads user instructions under `~/.gemini` and
`~/.gemini/config`. Inspect project skills and rules only between
the working directory and its checkout root. Skip duplicate file targets.
A project cannot enable the user's native memory or choose its location.

Upgrading permanently deletes Weft notes and their edit history. The client
deletes unsynced note drafts when it opens each profile. Save any needed
text before upgrading. Older daemons that require the two retired tables
cannot reopen the updated database. Create a fresh backup after updating
all machines. Existing encrypted backups remain unchanged and may contain
notes. The updated daemon skips these records during restore.

The backup covers connected machine data. A revoked machine's cached index,
unsent device-only work, active terminal processes, cloud deployment keys,
device private keys and separate CLI login files are outside its scope.
The file filter cannot identify all secrets. Ordinary project files, Git
history, environment variables and transcripts can contain credentials.
Inspect omission counts, keep the source and verify a restore. See
[transfer rules](guide.md#moving-a-project-between-machines) and
[recovery steps](setup.md#back-up-and-recover-a-space).

## Document previews

The client sanitizes Markdown before adding local images, math, code and
diagrams. Mermaid uses strict mode. Weft controls the theme, fonts and
sanitizer even when a diagram supplies its own configuration. Diagram
links are inactive. Office previews read embedded content and do not run macros.

HTML opens with browser scripts disabled. **Run** starts an isolated
interpreter for the selected local prototype. Inline JavaScript gets a
virtual document, local controls and timers. It has no browser, app,
network, device, credential or file APIs. Only a fixed renderer runs in an opaque
sandboxed frame. It displays sanitized output. The interpreter receives interactions within
this preview, so never type secrets into it. Running follows updates to
the visible file. Stop, hide the tab or switch to source to discard the
interpreter and its state. Only run prototypes you trust.

Video playback uses a local blob URL. The app blocks network media sources.

Open trusted documents only. Downloading a file or image gives the chosen
destination a regular, unencrypted copy. On iOS a temporary private copy
lasts through the system export dialog.

## Agent access to another machine

Only an active main turn can ask. Machine discovery exposes the names,
IDs and availability of enrolled, non-isolated peers. Agents can list registered projects and start
a thread on a paired machine without a prompt. The target harness can
run commands with the permissions of its daemon. Isolate machines that
should not participate in delegation. Direct execution permits arbitrary
programs as the destination daemon account, starting in one registered
directory. That directory is **not a sandbox**. Even a single invocation
can change files outside it, use the network or leave persistent changes.
Use a low-privilege account. Keep secrets out of arguments and output.

A live main turn can run `weft exec` between paired, non-isolated
machines without a client prompt. Each command gets its own short-lived
ticket. There are no reusable command grants. References, notifications,
transfers and provider routes do not authorize command execution.
Isolation on either side, device revocation, a changed source run, archive
or removal of the destination invalidate access. Restore cannot rearm it.
Revocation stops further use and signals active operations. It cannot undo
effects or recall results already delivered to the source, its agent,
history, clients or backups.

The Hub checks live devices, source revision, registered destination,
operation and opaque request binding. Only the encrypted daemon channels
carry arguments, proposed titles, instructions and output. The receiver
checks a separate directional Noise key and live ticket before accepting
one request. After the packet arrives the target must redeem that
ticket once with the Hub on its signed control connection. A pending
handshake cannot outlive a revocation and authorize new work. A lost
acknowledgment means the operation may have run.
Never retry automatically. Inspect the target before repeating work.

Execution receives a small allowlist of system variables, including the
destination PATH and home. It inherits no Weft tokens or preset secrets.
Programs may still read that account's files or invoke services. Process
group cleanup cannot reclaim work delegated to external services or
a process that escaped its Unix group. A cancellation acknowledgment
means the Hub withdrew the ticket. Check the machine for any remaining
effects, especially during a partition.
