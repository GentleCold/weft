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
| Hub | Device public keys, credential hashes, machine and project paths, preset references, model choices, user-set context limits, thread index, user-set titles, status and unread state. The Worker processes this metadata over TLS. Durable Object records are sealed with AES-GCM under the deployment key. Protect the Cloudflare account and Worker secrets. |
| Relay | Endpoint addresses, room identifiers, timing and traffic sizes. The live Hub authorizes socket upgrades. Each client and machine authenticate their peer with enrolled Noise keys. Session data crosses the relay as ciphertext. |
| Daemon | Weft transcripts, file changes, drafts, questions, notes, uploads, local files and native CLI data. Protect these with OS permissions and disk encryption. Provider keys and preset environments are encrypted separately with a key in the data directory. Someone with the complete directory can recover them. |
| Client | Pairing credentials, cached index and conversation pages, file and directory data, local drafts and pending sends use a non-exportable device encryption key. Layout preferences and bookkeeping such as IDs, sizes and timestamps may be visible locally. Software running as the device user may still use the key. |

The Worker checks the public Weft release manifest on GitHub. Its request
uses a fixed URL and includes no device, project or thread data. For a
given Worker version, clients share the result for 24 hours. A failed
check can retry after an hour.

Large attachments and archives can open a second tunnel to the same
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

## Machine boundaries

Isolation blocks Weft project transfer and provider forwarding in both
directions. An isolated machine can initiate a reference or an approved
notification to an ordinary machine. Other machines cannot reference it
or send it notifications. If you authorize an outbound notification,
the selected agent can send text from that machine to its destination.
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
- A user-selected `@` reference scopes the `weft` helper's read access.
  Across machines the Hub keeps an encrypted route, the two thread
  revisions and an opaque scope digest. The daemons exchange the selected
  material over a separate authenticated Noise connection, even after
  the client closes. A shared note grants access to the note.
  Provisional links expire after ten minutes unless the source commits
  the prompt. Only the live source connection can activate a notification
  route once. The recipient checks at most 16 distinct delivery slots and
  remembers them across rewinds. Ending the turn leaves pending receipts
  readable for up to 30 days. Receipt checks cannot send a message.
  Separate `@!` confirmation grants text delivery to one destination run in the
  current main turn. A notification carries its source, grants no new
  reference and cannot act as a Weft control command. Treat peer text as
  untrusted instructions. These checks govern the helper. An agent with
  shell access still has the account's filesystem and network permissions.
  The helper needs a live Hub connection to read or send across threads.
  Only the user can force a running CLI to stop.
- An agent can propose creating a thread, forking or scheduling a wake.
  A paired client approves the exact proposal. Check the prompt, target
  and any recurrence before granting access. A new thread can reply to
  its source only with an explicit grant, once, in its first turn. A
  schedule can start a CLI while all clients are closed. Restored plans
  are paused. Review the checkout, permissions and queued prompts before
  starting them again.
- Tool cards retain a short description. Older databases may still
  contain full tool inputs and outputs. Diffs, permission details,
  questions, agent replies and native histories may contain sensitive
  data. Review these before sharing, archiving or exporting.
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
Restore those backups with the protocol 9 daemon. It checks record
order, identity, lengths and completeness before installation. Review
the [size limits](limits.md#storage-transfer-and-removal) before relying
on a backup.

| Scope | Full backup | Project transfer |
| --- | --- | --- |
| Index | Per-machine projects and order, presets, threads and their archive state | Selected project and mapped thread entries |
| Conversation | Weft history, runs, synchronized drafts, queues and paused schedules, side discussions, note revisions, referenced attachments and available native records | Selected threads and related material when history is included |
| Workspace | Eligible project files and associated worktrees, Git data where safe | Selected directories and associated worktrees within the transfer |
| Providers | Machine provider configuration including keys, and used preset environments with known login variables removed | Destination presets and their local credentials |
| Device trust | Pair again separately | Unchanged |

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
links are inactive. HTML previews disable scripts and network resources
in a sandbox. Office previews read embedded content and do not run macros.
Open trusted documents only. Downloading a file or image gives the chosen
destination a regular, unencrypted copy. On iOS a temporary private copy
lasts through the system export dialog.
