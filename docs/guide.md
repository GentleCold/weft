# Using Weft

A thread follows a question across devices. Start with a build failure on
your phone, inspect the change at your desk and save the explanation for
the next person you ask about it.

| I want to… | Use |
| --- | --- |
| Switch models, projects or branches | [Continue the thread](#choose-where-to-work) |
| Try another approach from an earlier reply | [Fork](#follow-a-running-turn) |
| Add an excerpt to my draft | [Quote a selection](#keep-what-you-learn) |
| Link two threads | [Connect threads](#connect-threads) |
| Check on a job later | [Scheduled wakes](#scheduled-wakes) |
| Send a comment on specific lines | [Code review](#code-review) |
| Copy my work to another machine | [Project transfer](#moving-a-project-between-machines) |

## Shared inbox

Choose **Shared** beside search to send text or one file up to 20 MiB
to your paired clients. The Hub must be reachable. Your machines can be
off. A device paired later receives only new items. Select a file to
download it, or copy the text. Deleting an item removes it for all
recipients. The inbox holds 32 items and 80 one-MiB file parts in total.
Remove an older item if it fills up. Update the Worker and clients to
0.1.16 or later. Regular conversations stay separate.

## Choose where to work

Switch machines above the project list. Use the general directory or add a project.
Weft can create the directory for you. In the machine picker or project list,
drag an entry by its handle, or focus the handle and use ↑ and ↓. The
order syncs across devices. A woven mark identifies each project. Each thread keeps
its own message colour across devices, even after you rename, pin or
archive it. A green woven check marks a completed turn you haven't
read. Once you read it, the check stays beside the duration under the final
reply and disappears from the sidebar.

1. In the project, choose a harness, its account or model provider, and
   a model. Check the account when changing harnesses.
2. Leave **Branch** blank to work in the project. A branch name creates a
   separate checkout under `.weft/worktrees`. Threads sharing a checkout
   see each other's file edits.
3. Choose an effort level if the harness supports it. Each message keeps
   the level it had when you sent it.

Choose **New session** in the thread header or send `/new` to start
with an empty model context in the same thread. The model, working
directory, messages and notes stay in place. The previous conversation
stays in your history. On weftd 0.1.16 and later, a short hint after
`/new` or a harness switch lets the agent decide whether to look up
prior native sessions with `weft read`. Wait for pending turns and
questions to finish. The machine needs weftd 0.1.14 or later. Use **+**
beside the project for a separate thread.

**Continue** switches the engine or working location after the turn,
queue and questions finish. A new native run can look up the
earlier discussion. Old links still point to the files of their own run.
Check the active directory before requesting changes.

**Import** groups native CLI conversations by their original directory.
You can import the same readable conversation into several independent threads. **Search** (Ctrl/Cmd+F) looks for titles and
messages across machines or code in the current project. In a focused code
viewer the same shortcut finds text in that file. Right-click for local
actions such as copy, paste or select all.

## Write a message

Enter adds a line. **Shift+Enter sends.** Paste, drop or insert files at
the caret. Select all or use Copy on a sent message to include attachments.
Paste into the same window on the same machine to keep their order. Other
apps receive text. Draft conflicts let you compare both versions.

The composer and sent messages show a bar for Markdown quotes and a box
for each task. Move the caret into a marker to edit it. Copying the
message keeps the original Markdown, including the quote and list markers.

An orange dot on the tray means you have a saved draft. Tap the tray
to stash the current draft. Text, references and attachments
stay together. A pending copy is encrypted on the device until it syncs
to the thread's machine. Open the tray with an empty composer on any
paired device to take a draft back. This moves it out of the tray and
into the shared composer. Each thread has room for 64 synced stashes.
Entries marked **On this device** stay private until you bring them
back into the composer. This includes local drafts saved before sync was
available and drafts whose final file paths exceed the message limit.
Temporary stashes stay out of backups and forks.

| Desktop composer | Action |
| --- | --- |
| ↑ in an empty composer, then ↓ | Browse the last ten prompts and their files, then return to the draft |
| Tab or Shift+Tab | Indent or outdent a list item |
| Ctrl+J then K, then `i` | Enter Vim normal mode with English input, then return to insert mode with Chinese input |
| Ctrl/Cmd+click a link or click its arrow | Open the link |
| `/` | Find shortcuts, skills and native commands for this CLI |
| `@` at the start of a word | Search threads by title, machine or project. Use Tab, Shift+Tab or ↑ and ↓, then Enter. Esc dismisses the list. |
| `j` and `k` in Vim normal mode | Move one visible line down or up, including soft wraps |

Switching languages requires the corresponding keyboards. Weft leaves
active IME composition alone. On phones the composer follows the keyboard.
Long-press a word and drag the system selection handles to adjust the range,
including in a draft with images.

Open the model menu below the draft to adjust the model or reasoning
effort. Changing only the effort
keeps the current session and leaves queued messages alone.

In Codex and Claude Code, choose **Plan** in that menu to plan the
next message. The choice travels with the draft. Sending it returns the
composer to **Normal**. Messages into or out of plan mode wait for the
current turn to finish. You can still type `/plan` followed by the task.

The command menu reflects the installed CLI. Look for `/compact`
or `/goal`. In Codex, `/goal` checks progress, `/goal resume` resumes and
`/goal clear` clears the goal. Look for `/review` to request a review.
Where a shortcut overlaps a native command, choose the engine entry
marked `/cli:`. Availability varies by version, model and account.

## Follow a running turn

| Action | Effect |
| --- | --- |
| Insert message | Offer the message to the active turn. If unsupported or refused, try interrupting that turn and inserting the message. If it keeps running, queue the message. |
| Queue message | Wait for a normal finish. Move the message to the front, withdraw it or choose Edit to recall it into the composer. Send it again when ready. |
| Stop | Interrupt the current turn and pause the queue. A failed turn also leaves the queue paused. |

Offline messages wait on this device. Keep the installation until they
arrive. If a receipt is uncertain, check the other device and the reply
before resending. The agent may already have the message.

Open questions remain visible even while the agent works. Weft sends
an immediate notification for a question that lets the agent continue.
The question mark stays in the sidebar while it awaits your answer.
Tap a notification to answer. Use **Settings → General → Notifications → Test notification**
to check the sound on each device. Weft requests the softer Purr tone on
macOS. Other platforms use their native tones. Sound follows the device's
notification and focus settings.

Links to local images show thumbnails as they approach the screen.
Select one to enlarge it. Remote images stay links.

A small stack below the conversation shows the
current tool. Its top card changes with each call. Completed steps fold
into one summary per turn. Each subagent has its own stack and counts.
Running subagents stay at the end of the thread. Each card returns to
its original step when the subagent stops. Expand it for replies and steps with details. Calls without details
contribute only to the counts, even if a call failed.
Weft also shows skills and compaction when the CLI reports them. Read to the end
of the latest reply to clear the unread mark. If you switch away early,
this device keeps your place.

On a new device, keep the machine online. Weft shows recent messages
first. Each tick on the left rail represents one message you sent, including
messages inserted during a turn. Scroll or swipe the rail to browse a
long thread without moving the conversation. Click or tap a tick to jump.
With the rail focused, use the arrow keys, Page Up, Page Down, Home or End.
Older pages load on demand. Switching threads keeps the cached text visible
while Weft checks what changed.

Code blocks keep their original line breaks and indentation. Swipe
sideways inside a wide block or focus it and press ← or →. **Copy**
copies the entire block, including text outside the visible area.

If a message exceeds 8 MiB of stored JSON, **Long message excerpt**
shows only its beginning. Choose **Read original** after it finishes.
Use the page controls or focus the text and press ← or →. **Copy page**
copies the current plain text page. Esc collapses the reader. To mark
the reply read, reach the bottom of the last page. In **Files**, a
shortcut takes you back to the full reply to check links. Weft skips
extracting files and diagrams from incomplete Markdown.

Click a thread title to rename it. **Pin** moves the thread above the
projects on that machine. A tinted tile and a heavier title distinguish
pinned threads. Drag a handle to rearrange them or
focus a handle and press ↑ or ↓. Pins sync across devices. Each device
keeps its own order, which stays put as replies arrive. **Unpin** takes
the thread back to its project and opens the project if necessary.

Hover anywhere on the collapsed sidebar or press Tab to reveal the list over the
conversation. Layout transitions follow your system motion preference.

**Fork** on a finished reply keeps the original running. In the middle
of a turn the new thread ends at the selected paragraph and starts a fresh
CLI. The parent’s session ID stays out of the new thread’s index.
A completed turn can reuse its
native checkpoint. **Rewind** on a supported idle run
removes a prompt and later turns, returning the prompt and its files
to an empty composer. Changes on disk survive both actions.

### Loom

Tap **Weft** in the sidebar or the activity indicator below a running
reply. Choose a game at the top of the loom. Pause to switch games.
Each game keeps its own unfinished work on this device.

#### Shuttle

Choose **穿梭** to weave a landscape. A round takes about 45 seconds. Tap the board
or press Space to switch tracks. The arrow keys ↑ and ↓ select a track
directly. Collect diamonds and avoid knots. A missed stitch leaves a pale
thread in the finished picture.

For a faster round, choose **追金**. Stay on the diamonds or switch tracks
for a gold star worth triple points. A star speeds up the next two
stitches. From the fourth row on, you can chain two stars in each row.
Every six consecutive hits raise your multiplier, up to 3×. A knot breaks
the streak and costs one of your three spools. Finish a row without a miss
and collect both stars (one in the first three rows) to regain one spool.
When you run out, you can retry the same pattern. Only finished pieces go
in the album. Your best score stays on this device under the current pairing.

Choose **逐针** to play one stitch at a time without a timer. Weft uses
this mode when your system requests reduced motion. Sound starts off.
Phones use the full screen. On a wide desktop, you can dock the loom
beside a conversation or switch to a floating window.

Press **P** to pause or resume. Leaving the game pauses it. When a question
or completion arrives, tap the banner to return to that thread. Your
unfinished round and the last 12 finished pieces stay on this device
under the current pairing. Open **织物册** to see your finished pieces.

#### Weaving with real drafts

Pick **全部纹样** for 24 patterns on four to six shafts and 12 palettes.
Each shaft lifts a group of warp ends. The raised ends cross above the
weft. The line above the beater previews your next pick. Press **打纬**
or Space to weave it.

- **交织**. Exchange adjacent shaft positions to move the beads into
  their rings. Tap a swap button or press its number. The shuttle commits
  the current lift when the timer runs out. Beat early for a speed bonus.
  Every fourth consecutive match weaves in gold. Reduced motion disables
  the timer and the speed bonus.
- **织谜**. Match each of 12 rows. You have four moves beyond the minimum.
  Finish at the minimum for three stars. Ask for the next exchange with
  **提示** or undo an exchange on the current row.
- **自由织造**. Choose 24, 36 or 48 warp ends and dye groups in the
  pattern picker. Tap shafts to raise or lower them, keeping at least one
  of each. Pick a weft colour. **织一轮** adds a full pattern repeat
  starting with your edited pick. Undo a row or finish with **收边**.
  The loom finishes automatically at 72 picks.

**织物册** keeps the last 24 woven pieces separately from the 12 Shuttle
landscapes. Tap the fabric to enlarge it. Flip it over, scrub through the
picks or view the drawdown. **接着织** copies a piece into free weaving.
Save the full front, back or drawdown as a PNG, or export the threading,
lift plan and yarn colours as WIF 1.1. Check the sett, floats and shaft
count against your loom before weaving. A short or edited draft may leave
some ends unbound.

## Keep what you learn

- **Quote a selection.** Add a passage to the current composer,
  keeping any existing draft. The fork button below a reply opens a new
  thread to the right when space permits.
- **Take a note.** Open the note in the thread header to edit and save it.
  If another device saves first, compare the two versions before replacing
  the saved one. Agents cannot read the note through Weft.

## Connect threads

Type `@` at a word boundary or directly after a Chinese character.
The menus also recognize full-width `＠` and `／`. One list groups results under machine and
project headings. Search locally, press Tab to move and Enter to insert.
Select a creation result to open its thread. Sending `@{THREAD_ID}`
links the two threads. The agents can look up their native session
indexes and exchange messages across turns. Old message and note
markers are plain text.

To reach another machine, both machines must be online. An isolated
machine can mention a regular machine, but cannot receive mentions from
other machines. Renaming a thread keeps its links. With the 0.1.14
Worker, archiving a thread you already linked keeps it readable from
the original thread and stops collaboration. Archiving the sender or
changing runs ends the link. Select the target again after restoring
or if a previous Worker already removed the link.

The agent can run these commands inside Weft. Substitute the IDs it can
see. Reuse the same key for a retry within a turn.

```sh
weft read
weft read ID
weft send ID 'The build passed' --mode queue --key build-42
weft create-project ~/work/workshop --name Workshop
weft create --project Workshop --title 'Check build' --prompt 'Review the log'
weft create --harness agy --account --reference --title 'Review' --prompt 'Check the build'
```

`weft read` lists the current thread and its authorized links. Add a
thread ID to select one. Each thread lists its native CLI session IDs
from oldest to newest. The agent decides whether to open the corresponding
records where it has file access. Only the current thread is available
offline. Remote lookup requires weftd 0.1.16 or later on both machines.
An unavailable index is marked `unavailable`.

A live agent can run `weft create-project PATH [--name NAME]` on its own
machine. Use an absolute path or a path starting with `~/`. Weft creates
missing directories and defaults to the final directory name. The command
returns `id`, `name` and `cwd`. Pass the ID to `weft create --project` to
start a thread there. Retry the same path if confirmation is interrupted.
An existing project keeps its name and the default directory stays put.
Both the Worker and daemon must support project registration.

By default `weft send` inserts a message. Weft tries native guidance,
then an interruption if guidance is unavailable or refused. If the agent
cannot pause, the message waits. Use `--mode queue` to wait for the turn
to finish naturally. Stop is independent. Check an uncertain delivery
before retrying.

An agent starts an empty thread with `weft create`. The local defaults
match the current harness, account, model and effort. Use `--harness`
(`codex`, `claude` or `agy`), `--account` for native login or `--provider`
with a name or ID, `--model` and `--effort` to change them. Switching
harnesses defaults to native login. Add `--worktree BRANCH` for a separate
checkout. No messages or native checkpoint are copied.

The command returns the thread ID and registration status. Use
`--reference` to include the source thread ID in the first instruction.
The two threads can still find each other in `weft read` and
exchange messages after registration. Use the current `--turn` label
when supplied. To copy a conversation up to a reply, use **Fork** in the client.

## Work on another machine

Ask the main agent in a live thread to use another paired machine. Both
daemons must be online and outside isolation. Use the existing Worker
connection. No SSH setup or new pairing is needed. Follow each operation
in the source thread on desktop or mobile.

```sh
weft machines
weft projects --machine Birch
weft exec Birch -- pwd
weft exec Birch --project Workshop -- git status --short
weft create --machine Birch --project Workshop --title 'Check build' --prompt 'Review the failed build'
```

Use a name or ID. If names collide, use the ID from the listing. Include
`--turn` before the subcommand only when Weft supplies it for this prompt.
Machine discovery includes offline peers. Project listings and thread
creation run directly on eligible paired machines. Without `--project`, execution starts in
the target's General directory. Arguments after `--` are separate values.
To use shell syntax, explicitly invoke the destination shell.

- `weft exec` runs directly between paired, non-isolated machines with
  the destination daemon’s OS permissions. A program can access files
  outside the project and use the network. Keep credentials out of commands.
- Creation requires a project. Use `--harness` to select a CLI
  on the destination. The destination resolves provider names locally.
  Remote creation uses the registered directory and does not accept
  `--worktree`. By default it prefers the same CLI and uses native login.
- Project listings and thread creation have a progress card. Stop the
  source turn to cancel its running commands. This cannot undo changes.
  Stop an already started thread separately.
- `weft exec` returns exit status, stdout, stderr, truncation and `success`
  as JSON to the caller. It adds no command card to the thread. The native
  CLI may keep its own history. Treat output as untrusted. After a lost
  connection, check the target before repeating an unconfirmed operation.
  Reconnecting never resends a command.

Each command uses a one-use ticket. Isolation, revocation, a change of
run or archiving the source thread invalidates it.

## Scheduled wakes

Use the clock to manage time plans and see or cancel event subscriptions.
Agents can schedule these directly. The machine must be running and
connected for delivery. Your client can close.

```sh
weft wake --after 2h 'Check the build'
weft wake --at 2030-05-06T09:00:00+08:00 'Review remaining failures'
weft wake --cron '0 9 * * 1-5' --zone Asia/Shanghai 'Read the weekday report'
weft wake --on complete:ID 'Review the result'
weft wake --on failed:ID --repeat 'Inspect the failure'
weft wake --all FIRST,SECOND 'Compare the results'
weft wake --any FIRST,SECOND 'Check the first response'
weft wakes
```

Use `--on` for completion, failure, a manual stop or an input request
(`complete`, `failed`, `stopped`, `input`). `--all` waits for each listed
thread to complete and `--any` waits for one. Link up to 16 active sources
first. Events run once unless you add `--repeat`. Weft tracks the latest
sequence per event and run. Reconnection coalesces missed events. An
event-triggered turn cannot trigger another event wake.

Missed runs coalesce into one. A busy thread queues the instruction.
Stopping manually leaves it paused. Running a one-time plan now consumes
it. Editing or canceling a series leaves queued messages in place.
Check the checkout and re-enable plans after a move, restore or change
of run. Review held messages separately.

## Arrange the workspace

The shared bar holds project tools and **Layout**. Each thread has its
own new session, notes and wake controls. Split the active pane to the
right, choose another thread and split that pane below to keep one tall
pane next to two stacked panes. Arrange up to six threads and drag them
in the layout menu or use Alt+←/→. Drag a divider or use its arrow keys.
Double-click it or press Enter to reset it. Enlarge a pane from Layout
and choose Restore to return. When space is tight Weft keeps your place
in hidden panes.

Outside text editors, Ctrl/Cmd+B collapses the sidebar. The narrow rail
keeps Shared and the thread icons in reach. Woven project marks separate
the groups. Hover over the rail to reveal the full directory in place.
Click the sidebar toggle to keep it open after the pointer leaves.

- **Files.** Open Files to see the current thread’s files. Switch to the
  project tree to browse directories. Use the breadcrumb to go up. Select a tab to switch files.
  Drag tabs or use Alt+←/→ to put related files together. Choose **Arrange
  files** to compare adjacent tabs side by side, top to bottom or in a
  grid of up to four. In the project tree or thread files you can also
  select two to four files and compare them in one step.
  On a phone, swipe the tabs to scroll and use the
  same menu to move them. Select a pane to search or download its file.
- **Thread files** lists the latest replies first,
  with pictures in reading order. Select several entries to remove them
  across devices. Undo or share a file again to bring it back. The
  original messages, attachments and files stay intact.
- **Pictures and diagrams.** Click a picture to open, step through or
  pin it above the conversation. Pictures and Mermaid diagrams open on a
  light backdrop. A visible thumbnail opens in place and the preview
  returns to it when closed. Pinch or use + and − to zoom, and press 0 to fit.
  Click outside the image or press Escape to close. Pin either preview and
  drag its lower edge to resize. Unpin to return to the preview. Pinning
  creates no files. Select text in a Mermaid diagram or Ctrl/Cmd+click to enlarge.
  Touch controls can enlarge and pin it too. Return to the reply, copy
  the diagram source or save it as a `.mmd` file.
- **Documents.** Preview Markdown, images, PDF, static HTML, DOCX,
  XLSX and PPTX. In the app, choose Download and select a destination
  in the system dialog. A cached copy can be saved while offline.
  Wait for confirmation. See [preview limits](limits.md).

## Code review

Open **Files → Git** for the working tree, branches and commit history.
The log separates commits unique to the selected branch from those already
in the review target. Choose a commit to see its message, patch or files. Compare against a branch
for the net change. The patch tree groups files by directory.

1. Choose unified or side-by-side diff. Expand up to 20 lines above or
   below a hunk at a time. Select code normally. Hold Space and drag to pan.
2. Select lines in the file or patch. Add a comment, check the target
   thread and press Shift+Enter. The comments list links to the discussion.
3. Mark reviewed files and choose **Finish review**. Next time, use
   **Since last review**. Compare the whole branch if the commit is gone.

Git shows tracked and ordinary untracked files. One summary at the end of
the thread collects edits the agent reported outside Git's view, including
ignored files and changes outside the repository. Without Git it includes
all reported edits.

| In the read-only viewer | Action |
| --- | --- |
| Ctrl/Cmd+F or `/`, then `n` or `N` | Find in file, next or previous |
| Ctrl/Cmd+click or `gd`, `gr` | Request a definition or references |
| Ctrl+O, Ctrl+I | Navigate back or forward |
| `h j k l`, `w b e`, `0 ^ $` | Move by character, line, word or line boundary |
| `gg`, `G`, `42G`, Ctrl+U/D | First, last, specified line or half a screen |

Tab to the diff. Use ↑ and ↓ to select a line, ← and → to switch
between the old and new sides, and Enter to open that revision.
Ctrl/Cmd+click, `gd` or F12 jumps to a unique definition.
On touch screens, use the definition button. [Language servers](setup.md#language-servers)
can follow symbols across the working tree. In an older revision Weft
checks the syntax of that file at that revision. Ambiguous links stay put.

Open **Terminal** on the right. Select a machine and a starting directory,
then press **+** or resume a shell shared with your other clients. The stop button sends Ctrl+C to
the current command. The trash button ends the shell. Copy or
paste with the buttons, Ctrl+Shift+C/V or Cmd+C/V on Mac. Without a
selection Ctrl+C can interrupt a job. Ctrl/Cmd+click opens a link.
Check multiline pastes. Restarting the daemon ends its terminals.

On a phone, Search and Files sit beside the title. Open the grid for
notes, instructions, terminals, scheduled wakes and other open panes.
Find Git under Files.
Choose Archive at the foot of the sidebar to replace the project list
with archived threads on the selected machine. The current conversation
and draft stay open. Search by title or project, then open, restore or
delete a thread. Choose Back to threads in the same spot or use system
Back to return to your place in the list. Archived threads appear last
in the @ picker. Tool calls with no details share
one count per visible turn. Expand a summary to inspect available details.

## Engines and usage

In **Settings**, select a machine. Sign in on the harness row or save
an address and key under **Model providers**. Every harness can use a
provider. Choose the source inside the thread. The model menu shows the
provider's list or local suggestions. You can also enter a model ID.

Check updates manually or use one switch for all harnesses on this
machine. A partial selection keeps its old behavior until you change
the switch. Inspect raw settings on each harness row. Review
[machine access](security.md#machine-boundaries) before routing requests
through another machine. Only the trusted client can approve invitations.

- **Memory and instructions** shows project rules, available prompt
  additions and memory sources. Turning off memory reading hides past
  memories. A missing index can mean the CLI has yet to consolidate them.
- **Extensions** manages shared skills in `~/.agents/skills`. Disabling
  moves them to `~/.agents/skills-disabled`. Weft maintains links for
  Claude Code. Built-in, project and separately installed skills keep
  their own scope. Restart the CLI after changes.
- **Usage** shows daily activity by machine, project and engine. Select a day
  in the calendar to see its totals and shares. Select it again to clear it.
  The trend compares two 14-day periods ending on the selected day or the
  last day in view. Switch to **Monthly** for the full date range. Hover,
  tap or use the arrow keys to inspect a bar. Expand the measurement notes
  for details. Claude Code and Codex show the last request's input tokens
  and the turn's output. Antigravity reports window occupancy separately.
  Offline machines show the last saved values. These figures cannot
  predict charges.
- **Storage** shows local usage. Clearing downloads keeps pairing, drafts,
  pending messages, reviews and backups. Reopening uncached files needs
  a connection.

Open **Context limit** from the thread title or a reply’s woven meter.
**Auto** uses the window reported for that reply. A custom limit of up to
1,000,000 tokens syncs across devices. The meter uses it when the window is unknown or larger.
Open the meter to compare both percentages. Codex reports the last
request, Claude Code its input including cache, and Antigravity the
occupied window. Weft skips missing readings. Changing the limit leaves
usage totals and message text intact.

After a window is known, Weft can request earlier native compaction on
the next turn with Codex (at least 32,768 tokens) or Claude Code (at least
100,000). The CLI controls timing. Otherwise the limit only warns, including
on Antigravity. It cannot enlarge the model window.

## Moving a project between machines

For one thread, choose **Copy to another machine** in its menu. Pick an
existing project to copy the discussion, notes, attachments and available
native history without changing the destination files or worktrees.
Choose a new directory to include project files and related worktrees.
The original thread stays in place. Verify the copy before using it.

For a project with several threads, follow these steps.

1. Connect both machines, turn off isolation, finish work and sync drafts.
2. Choose project transfer and enter a fresh absolute path with an
   existing parent. The source stays in place.
3. For files alone, choose the project or one checkout. For history,
   start at the project root. Copies use the matching CLI and its native
   login on the destination. Include selected threads, worktrees, referenced
   attachments and available native conversations.
4. Review [exclusions](limits.md#storage-transfer-and-removal). Keep the
   app open. If the destination finishes but the project is missing,
   use the pending transfer under **Backups** to finish registration.
5. Verify branches, files, conversations and attachments. Check CLI
   credentials, access, queues and schedules before continuing.

For several projects and machine settings, use a [full backup](setup.md#back-up-and-recover-a-space).
Check [what it contains](security.md#client-archives).

## Archive and restore

Archive a finished thread to keep its messages, files and notes available
for reading. An `@` reference still gives read-only access to its session
index. It cannot
receive instructions or run a schedule. Restore it to continue.
Review held messages and schedules explicitly.

Permanent deletion is available in the archive. It leaves the native
conversation in the CLI. Weft cleans up only unused, clean managed
checkouts with merged work.
