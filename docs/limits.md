# Limits

## Connection and recovery

- Each installation uses one Worker with its own hostname, Hub and relay.
  New connections need a route to it even when the daemon shares the
  client's machine. The app needs direct access or a system-wide tunnel.
  Running turns can continue during a network outage. Scheduled work
  waits for a connection. Search and file refresh need an online machine.
- New devices need approval from the trusted client. If its private key is
  lost, set up a fresh Hub and restore the data. An archive cannot replace
  a device key. Use matching releases and retain an independent way to
  reach each machine. The client reads v3 archives only.
- Restarting a daemon interrupts an active turn. Its next prompt can
  resume a native conversation if the CLI still has it. Review a paused
  queue before continuing. A message sent offline may wait for you to
  reopen the thread. Check uncertain delivery before resending.
- On phones, Weft tries to keep the connection open during short app
  switches. The system can still suspend the app or drop its network
  access. Returning checks the existing connection and automatically
  reconnects if needed. A suspended phone can delay or miss notifications.
  Opening the exact thread from a system notification requires the OS to return its ID.
  A cold start may open just the app.
- One exit machine can forward HTTP requests. Uploads and replies stream
  in 32 KiB chunks. The provider's own size limits still apply. Weft retries
  a transient connection failure up to five times within 20 seconds, only
  before dispatch. An interrupted request can end a turn. This route does
  not support WebSocket connections to the provider.

## Threads and agents

The usage dashboard sums each reporting turn’s last input size and
reported total output. Provider billing may include intermediate calls.

| Operation | Boundary |
| --- | --- |
| Prompt | 2 MiB of UTF-8 JSON including escaped text and attachment metadata |
| Long replies | Above 8 MiB of stored JSON, read or copy the original as plain text, about 128 KiB per page. Reading uncached pages needs the machine online. |
| Answer to an agent question | 64 KiB per answer |
| Upload or ordinary file download | 20 MiB per file |
| References | 128 distinct selections per message |
| Thread links | 4,096 per Hub including parent links. Unsubmitted selections expire after ten minutes. |
| `weft send` | 16 sends per turn, 6,144 bytes each, eight hops per chain |
| Cross-machine access | Three concurrent jobs per source thread, four per destination machine, 64 outstanding jobs per Hub |
| Remote creation | 120 characters in the title, 6,144 bytes in the prompt, 40 seconds to confirm launch |
| Remote execution | Five minutes, no interactive input. First 16 KiB of each output stream retained. Exceeding 4 MiB on either stream stops the job. |
| Remote project list | 96 KiB of JSON |
| Scheduled wakes | 16 plans per thread, 6,144 bytes per instruction |
| Search | 100 message results or 200 matching code lines |
| Terminals | 16 per machine, last 1 MiB of each available for replay |

Helper requests also have an 8 KiB encoded size limit. Wakes use
a deadline, five-field cron or events from up to 16 linked sources. A sleeping or disconnected machine
can miss a deadline. Missed occurrences of a series coalesce. Running a
wake may use paid inference. Cancel future runs and withdraw queued
instructions separately.

Capabilities depend on the installed CLI, version, model and account.
Steering, goal management, effort, persistent mode, skill reports, usage,
async questions and sub-agent events can differ. The client can group
only the activity the CLI identifies. Ordinary tool output stays in the
native history. Imported conversations can omit images, tool output or
nested activity. A native fork needs a completed checkpoint. Rewind
requires an idle supported run and an empty draft. It leaves file edits
on disk. Memory and instructions shows available files and known settings.
Only the CLI can say which content reached a model.

A terminal ends with the daemon. Start long-lived jobs in a separate
session manager. Replay can begin in the middle of a full-screen redraw.
The terminal with keyboard focus answers application queries. Mouse
reporting uses SGR. Input echo depends on the round trip to the machine.

## Reading files and reviewing code

- A directory listing holds up to 2,000 entries. Git history shows up to
  500 commits. A historical text blob is limited to 2 MB. Patches can
  be clipped at 512 KiB or 20,000 lines. Context expansion skips sources
  over 100,000 lines or with a line longer than 32,768 UTF-16 units.
  Open the source separately to see more.
- In-file search covers the loaded file. A browser's page search covers
  only rendered turns. Use Weft's message search for earlier history.
  Highlighting is skipped for large files. Semantic navigation depends
  on an enabled language server and a usable project index. A name match
  alone cannot establish which definition a reference uses.
- Document previews are read-only. HTML is limited to 2 MB.
  Interactive preview supports inline CSS, common form controls, timers
  and inline JavaScript in a virtual DOM. It cannot load external
  libraries, linked files or network resources. Browser-specific APIs,
  canvas and exact layout measurements are unavailable. The interpreter
  has a 48 MiB memory limit. Live updates stop on expensive scripts or
  large DOM snapshots (over 256,000 characters, 1,600 less-than
  signs or 4,000 equals signs). Do not enter secrets into previews.
  Office packages have a 64 MiB expansion budget and at most 4,096
  entries. DOCX and PPTX XML parts are limited to 8 MB. DOCX groups
  80 blocks per page. Spreadsheet previews stop at 5,000 rows or 128
  columns per sheet and have a shared workbook budget. Complex layouts,
  fonts, drawings, animations and encrypted documents may need the
  original application.
- The system picker controls where mobile downloads land. Keep space for
  a temporary copy. Once saved, files are outside Weft's encrypted cache.

## Storage, transfer and removal

- The client targets 160 cached threads or 768 MiB of history and 1 GiB
  for file data. It keeps up to 20 recently used background threads with
  a 112 MiB working budget. Active content, pending edits and decoded
  media can need additional memory. Device quotas may evict data sooner.
- A project snapshot allows up to 200,000 files with a 100 MiB per-file
  limit. Transfers and backups allow 128 MiB per record and 8 GiB of
  expanded data per machine. Large threads can span records. A 10 GiB
  thread can sync in pages and still exceed the backup limit. Keep an
  independent copy of the stopped daemon's entire data directory, CLI
  homes and projects. Large files, dependencies such as `node_modules`
  and `.venv`, build caches, links and known sensitive paths may be
  excluded. Git history has separate safety checks. Inspect the result
  before deleting the source. Keep independent backups of valuable files.
- A shared or dirty managed checkout, or a branch with unmerged commits,
  can remain after permanent deletion. Offline machines reconcile removal
  after reconnecting.

## Platforms

The interface uses Chinese and a light theme. macOS builds target Apple
silicon. The macOS application is not notarized and the Windows installer
lacks a publisher signature. Android installation requires user action.
The iOS package needs signing. Verify installation and update steps for
your platform in [setup](setup.md#downloads).

Browser tests at phone widths exercise layout and touch interaction.
System file pickers, keyboard switching, camera focus, notifications and
platform installers still need verification on each target device.
