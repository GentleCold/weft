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
off. A device paired later receives only new items. Common images up to
4 MiB appear as you scroll. Select **Preview** to load a larger image.
Select an image to zoom in, or its file name to download the original.
You can also copy the text. Deleting an item removes it for all
recipients. The inbox holds 32 items and 80 one-MiB file parts in total.
Remove an older item if it fills up. Update the Worker and clients to
0.1.16 or later. Regular conversations stay separate.

## Choose where to work

Choose a machine above the project list or focus its name and press ↑ or ↓.
Scroll down for more machines. Switching machines leaves the conversation open.
A number beside another machine counts unread threads outside the shared
pin list. A small arrow at the edge of the list points toward unread
machines out of view. On a tablet, tap a shortened machine name in the
collapsed sidebar to see the full list before choosing. Add a project
to get started. Weft can create the directory for you.

Drag a handle to reorder machines or projects. With the handle focused,
press ↑ or ↓ to move the row. The order syncs across
devices. A woven mark identifies each project. Each thread keeps
its own message colour across devices, even after you rename, pin or
archive it. A green woven check marks a completed turn you haven't
read. Once you read it, the check stays beside the duration under the final
reply and disappears from the sidebar.

1. In the project, choose a harness, its account or model provider, and
   a model. Weft remembers the last successful selection for each
   harness on that machine. Changing harnesses restores its own choices.
   Choose a worktree separately each time.
2. Leave **Branch** blank to work in the project. A branch name creates a
   separate checkout under `.weft/worktrees`. Threads sharing a checkout
   see each other's file edits. A new worktree links missing project
   skills individually from `.agents/skills`, `.agent/skills` and `.claude/skills`. Edits to
   linked skills change the original. Windows may require Developer Mode.
3. Choose an effort level if the harness supports it. Each message keeps
   the level it had when you sent it.

Send `/new` to start with an empty model context in the same thread.
The model, working directory and messages stay in place. The previous conversation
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
You can import the same readable conversation into several independent threads.

**Ctrl/Cmd+F** follows the last area you used. In a thread, it searches that
thread's messages, including older history. Pick a result to go to the message.
In the directory, use **Search** for titles and messages across machines or
code in the current project. In Skills, the shortcut selects the filter.
In a text file it finds text in the source. In a diff it searches the current
patch, including both sides and expanded context. Use Enter or
Shift+Enter for the next or previous match.

Right-click for local
actions such as copy, paste or select all.

## Write a message

Enter adds a line. **Shift+Enter sends.** Paste, drop or insert files at
the caret. Select all or use Copy on a sent message to include attachments.
Paste into the same window on the same machine to keep their order. Other
apps receive text. Draft conflicts let you compare both versions.

At the end of a draft, type three backticks and an optional language, then
press Enter to start a code block with a matching closing line. Inside a
top-level block, use **Alt+Enter** or the return arrow beside Send to write
below it. This also closes an unfinished block. Fences nested in lists or
quotes stay manual.

The composer and sent messages show a bar for Markdown quotes and a box
for each task. Move the caret into a marker to edit it. Copying the
message keeps the original Markdown, including the quote and list markers.

A pencil by a thread counts one unsent draft plus each item in the tray.
The collapsed sidebar shows just the pencil. The directory remembers the
last count seen on this device and refreshes it when the thread opens.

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
In Antigravity, start a turn first. If the connected model reports
thinking levels, its choices appear here and under `/effort`. Switching
models or providers leaves the next model at its own default. A copy on
another machine uses the destination CLI's default thinking level.

Choose **Plan** in that menu to plan the next message.
The choice travels with the draft. Sending it returns the
composer to **Normal**. Messages into or out of plan mode wait for the
current turn to finish. You can still type `/plan` followed by the task.

The command menu reflects the installed CLI. Look for `/compact`
or `/goal`. In Codex, `/goal` checks progress, `/goal resume` resumes and
`/goal clear` clears the goal. Look for `/review` to request a review.
Where a shortcut overlaps a native command, choose the engine entry
marked `/cli:`. Availability varies by version, model and account.

If Claude Code reports an unknown skill, Weft pauses the queue. Check
**Extensions** on the thread's machine. Recall the message and select
an available skill, or remove the command to send just the question.
Weft never resends the text automatically.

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
in place. A progress message, skill or remote card starts a new group. Each subagent has its own stack and counts.
Running subagents stay at the end of the thread. Each card returns to
its original step when the subagent stops. Expand it for replies and steps with details. Calls without details
contribute only to the counts, even if a call failed.
Weft also shows skills and compaction when the CLI reports them. Read to the end
of the latest reply to clear the unread mark. If you switch away early,
this device keeps your place.

To come back later, open the thread menu in the sidebar and choose
**Mark as unread**. This reminder syncs silently and stays even in an
open pane. Select the thread again or choose **Mark as read** to clear
it. Archiving also removes the reminder. New replies and questions
still get their own notifications.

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

Click a thread title to rename it. **Pin** moves the thread above the projects.
All machines share this list, even when one is offline. With multiple
machines, each pin shows its machine name. Opening a pin keeps the
current machine and its projects in view. Select a machine name to
change the projects below the pins without switching conversations.

Pins and projects scroll together. Drag a handle or focus it and press
↑ or ↓ to rearrange pins across machines. The order syncs across devices.
New pins go first. Replies leave the order unchanged. **Unpin** takes
you to the original project and expands it if necessary.

Project threads follow recent activity. Forks stay with their parent.
A new reply moves the whole group up.

Hover anywhere on the collapsed sidebar or press Tab to reveal the list over the
conversation. Layout transitions follow your system motion preference.

**Fork** on a finished reply keeps the original running. In the middle
of a turn the new thread ends at the selected paragraph and starts a fresh
CLI. The parent’s session ID stays out of the new thread’s index.
A completed turn can reuse its
native checkpoint. **Rewind** on a supported idle run
removes a prompt and later turns, returning the prompt and its files
to an empty composer. Changes on disk survive both actions.

## Games across devices

Open **Weft** at the top of the sidebar. Select the current game name
to switch games. On desktop, **游戏全屏** hides the conversation. Exit with the same button or Escape.
Narrow screens use the full window automatically.

Open the same game on any paired client to continue. Each game shares
its latest progress and settings automatically. Pause Weave Rush before
switching devices to save your run, album and records. Offline changes
sync on reconnect or the next open. Choose which progress to keep if both
clients made changes or their independent saves differ after an upgrade.
If a shared save is unreadable, open the game on a client with a good
copy and confirm **用本机进度修复** to replace that save on all devices.
After pairing a new client, open games on one that already has access.
No machine needs to be online.

For Dots and Boxes, Paper Soccer or Sprouts, choose **新一局 → 双人**
and start the game. Pass the same screen between blue and orange,
even offline. **悔棋** takes back one move. Each game has one current
board. Starting a new game replaces the previous one. Update the Hub
and paired clients to v0.2.0 or later to sync Paper Soccer and Sprouts.
Earlier clients may show newer saves as pending until updated.
A separate invitation match from an earlier release stays on the old
table until it expires.

### Paper Soccer

Choose **纸上足球**. Both players move one ball. Tap a highlighted neighbor
or swipe from the ball. Blue attacks the top goal and orange the
bottom, even after switching the starting player. Use arrows, Q/E/Z/C
for diagonals or the number pad.
A segment can be used only once in either direction. Crossing diagonals
do not meet. Reaching a wall or a visited dot keeps the turn. You
cannot travel along a wall. Score to win. An own goal or running out
of exits loses.

### Sprouts

Choose **豆芽棋**. Start with 2–8 dots. Drag a line between dots, or tap
both endpoints to suggest a route. Tap the same dot twice for a loop.
Move the new dot along the preview and press **落子**. Use **重画** to
discard it. On the board, cycle through dots with the arrow keys,
press Enter to select each endpoint, move the marker with the arrow
keys and press Enter to commit. To draw a specific route, press F
after selecting the first dot. Use arrows for straight steps, Q/E/Z/C
for diagonals and Backspace to undo a step. Reach a dot and press
Enter to preview. Escape cancels the line.

Each arc around a dot indicates one available connection, up to three.
A loop uses two. Each new dot has one left. Lines cannot cross, pass
through another dot or overlap. The digital board samples a 65 by 73
mesh, so a new dot and its line need free space. The last player to
draw wins. Use the download button on the finished board to save a PNG.

### Dots and Boxes

Tap **Weft** at the top of the sidebar and choose **点格棋**. Tap a
dashed line between two neighboring dots to draw an edge. On a keyboard,
Tab to the board, move with the arrow keys and press Space or Enter.
Complete a square to score one point and play again. A shared edge can
score twice. When all squares are taken, the higher score wins. Equal
scores are a draw.

Choose **新一局** to set 1–12 columns and rows independently. Against
the computer, choose one of three difficulty levels. Pan large boards to
reach the edges. **提示** suggests a move. In solo games, **悔棋** takes
back your last move and the computer's replies. **换先再战** swaps the
starting player after a game.

### Weave Rush

Tap **Weft** at the top of the sidebar and choose **织潮**. Your shuttle
fires automatically. Drag on the board, hold the mouse towards a target
or use WASD or the arrow keys to steer. Tap **冲刺** or press Space to
dash through danger. Red dashes warn of a charge. Leave a red circle
before it fills. A dash through a red projectile turns it into fiber.

Cross your trail to draw enemies together, turn red shots into homing
needles and gather fiber. Catch a charging insect for a piercing dash.
Graze a shot to power up the next loop. Dash just before impact for a
slowdown and a shorter cooldown. Close a loop just before the trail
fades for 60% more damage.

A small loop restores dash energy, a wide loop draws in fiber and a
long narrow one cuts along its axis. Within five seconds, reverse
direction around an adjacent group to make a figure eight and pull
enemies into a vortex. Circle the same center twice to strip armor,
pin enemies and detonate. Only effective loops count. Chain them within
4.5 seconds for a shock wave every third loop. Damage breaks the chain.

Loop around a landmark to light it and claim its effect. Try catching
a well when you need health or a bell when shots surround you. Two lit
landmarks cut enemies crossing the line between them. Light all three
to freeze and damage enemies inside the triangle. Each region has a
fresh set of landmarks. Catching enemies and a landmark together also
freezes nearby enemies. Capture two different traits in one loop to
borrow their effects for eight seconds.

Collect teal fiber to level up. Tap one of three upgrades or press 1–3.
Use R to redraw. You start with three redraws. Carry up to six weapons
and raise each weapon or support ability to rank three. **图鉴** shows
the 51 weapons, 15 abilities and 24 pair bonuses. Get both parts of
a pair to a combined rank of three. Try **分梭** with **纺轮** to put
blades around every companion. The 42 stamped weapons combine seven
attack patterns with six elements. Match the small stamp to its listed
ability for 55% more damage at the same rank threshold.

At levels 5, 12, 21, 32 and 41, watch for ten rare relics. **双梭**
adds a second trail. **借命** trades all but one life for a temporary
shield after a perfect dash or a successful loop. Check **图鉴** for
the other tradeoffs. Each act also has a ten-second challenge. Chase
a courier, catch both swarms in one loop, turn or dash through three
shots, defeat a wandering champion or save a loom with two loops.

The six regions each have six landscapes. Vines anchor your line, kilns
ignite it, currents push you and ice makes you slide. Dash to shatter
ice, thread portals together or light a dark valley with a loop.
**缓行** heals two points. **险路** brings tougher enemies and more local
variants in exchange for two redraws and a stacking 14% attack boost.

Circle the gold core in front of a ruler to interrupt it and steal an
attack. Cut webs with a dash, catch the delayed image of your own path,
or reclaim fiber from the queen. Starting in act three, dash through or
enclose the three cocoon cores to break a shield early. When the timer
runs out the tide intensifies. You have six seconds before escalating
health loss begins.

After the third boss and every later victory, select **收织** to finish
the cloth or take another route. Your gear and score carry over. Act
four adds double traits, seven combines terrain and ten pairs rulers.
Break their beam with a dash or a figure eight. Later acts counter
your gear, mirror your path and combine multiple boss attacks. At level
45, each full XP bar grants health, 200 points and mastery. Mastery
adds a needle, chain lightning and an echo at ranks one, three and six.

Tap **自动游玩** or press F to steer, dash, upgrade and choose routes
automatically, including into endless play. Tap **接管**, press F again,
move or dash to take over. Press P or tap pause to take a break. Leaving
the game pauses play and turns off autoplay. Outside desktop full view,
a thread notification also pauses play. Tap its banner to return to the
thread. Select **每日** for the same starting seed across devices, refreshed
at midnight UTC. From the start or result screen, replay the local best
or the daily best at normal or triple speed. Long endless recordings
restart at a gate after 24,000 inputs. Earlier rulesets keep their own
saves. Their recordings cannot resume under the new rules.

Every four seconds, the path or the area enclosed determines which warp
ends rise. Perfect dashes and last-moment loops weave in gold. Returned
shots change the yarn. Figure eights, twin shuttles and bosses change
the draft. Finish an act unhurt to add gold edging to its crest.
Each piece keeps the latest 70 samples. Open **织物册** to inspect the
last 24 pieces, flip the cloth, replay the picks or export PNG
and WIF 1.1 files. Check shaft count, floats and
sett before weaving. Earlier work, including partial pieces, remains
available to view.

## Quote a selection

Add a passage to the current composer, keeping any existing draft.
The fork button below a reply opens a new thread to the right when space permits.

## Connect threads

Type `@` at a word boundary or directly after a Chinese character.
The menus also recognize full-width `＠` and `／`. One list groups results under machine and
project headings. Search locally, press Tab to move and Enter to insert.

Choose an online peer under **Machines** to tell the agent which machine
you mean. The message shows the name and carries `@{machine:ID}` so a
rename keeps the same target. This keeps the current thread in place and
grants no access to other threads. Both machines must be non-isolated.

Choose a thread under its project to link it.
For matching titles in one project, look for the branch or creation time
and, when available, a short excerpt from a recent user message cached
on this device. Only the thread reference goes into the draft.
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
weft create --project Workshop --title 'Check build'
weft create --harness agy --account --title 'Review'
```

`weft read` lists the current thread and its authorized links. Add a
thread ID to select one. Each thread lists its native CLI session IDs
from oldest to newest. The agent decides whether to open the corresponding
records where it has file access. Only the current thread is available
offline. Remote lookup requires weftd 0.1.16 or later on both machines.
An unavailable index is marked `unavailable`.

To read a thread on another machine that you explicitly mentioned with
`@`, run `weft read ID --messages` from the selecting thread. Both
daemons must be online and running 0.1.35 or later. An isolated machine
can read a mentioned thread on an ordinary machine, even when
`weft machines` is empty. This requires no project listing or remote
command. Selecting a machine alone does not link a thread.

The newest eight user and agent messages appear in chronological order.
Use `--limit 1` through `--limit 32` to change the count. To continue
backwards, pass the returned `before` value to
`weft read ID --messages --before CURSOR` until no cursor remains.
Prepend older pages. If a long message spans pages, join the text with
the same ordinal. Each page carries up to 64 KiB of text.

Use `weft delete THREAD_ID` to archive an idle child or a thread the user
mentioned from the current thread with `@`. Restore it from **Archive**.
Only `weft delete THREAD_ID --purge` permanently removes an already
archived thread, including its Weft history. Use the full ID.
The link must predate the archive and still be valid. Mentioning an
already archived thread grants read access only. You cannot delete the current thread,
a thread that only mentioned you, or an unrelated thread. Both machines
must be online. If confirmation is lost, check Archive before retrying.

A live agent can run `weft create-project PATH [--name NAME]` on its own
machine. Use an absolute path or a path starting with `~/`. Weft creates
missing directories and defaults to the final directory name. The command
returns `id`, `name` and `cwd`. Pass the ID to `weft create --project` to
start a thread there. Retry the same path if confirmation is interrupted.
An existing project keeps its name and directory.
Both the Worker and daemon must support project registration.

By default `weft send` inserts a message. Weft tries native guidance,
then an interruption if guidance is unavailable or refused. If the agent
cannot pause, the message waits. Use `--mode queue` to wait for the turn
to finish naturally. Stop is independent. Check an uncertain delivery
before retrying.

Use `weft switch --list` to see existing branches under `.weft/worktrees`,
including nested paths such as `.weft/worktrees/feat/search` and
checkouts with no active Weft thread. Discovery requires a
unique branch within this project and a name of at most 512 UTF-16 units.
Use
`weft switch --worktree feat/search` to move the current thread there, or `weft switch --root` to
return to the project directory. Add `--project NAME_OR_ID` to choose another
registered local project. By itself, `--project NAME_OR_ID` selects that
project's directory. The client offers these branches when starting or
moving a thread. Update the Hub and daemon to 0.1.33 or later. If you
downgrade that daemon after reuse, permanent deletion stays disabled
until the daemon supports safe checkout cleanup again.

For a plain checkout restored before 0.1.33, inspect its contents and
confirm it still belongs to the project before copying it again. Stop
the daemon when idle and run
`weftd confirm-checkout /path/to/project/.weft/worktrees/topic` locally
with the same data directory, then start the daemon. This records the
directory identity only when the installation receipt, the saved location
of the current or an earlier run and the original history still match. Never confirm a replacement
folder or remove Git metadata to make it eligible.

A pending switch leaves the running process in place. It takes effect only
after this turn succeeds and the thread is idle. A stop, failure, queued
message or background task cancels the request. Check the location before
continuing. History stays in this thread. The next turn in a different
directory starts a fresh native session with the same account and engine.

An agent starts an empty thread with `weft create`. The local defaults
match the current harness, account, model and effort. Use `--harness`
(`codex`, `claude` or `agy`), `--account` for native login or `--provider`
with a name or ID, `--model` and `--effort` to change them. Switching
harnesses uses the last client selection for that harness on the same
machine. Without a saved choice it uses the native login. Agent-created
threads leave the client's choice intact. Add `--worktree BRANCH` for a separate
checkout. No messages or native checkpoint are copied.

The command returns the thread ID and registration status. The new
thread stays idle until you send a message, for example
`weft send THREAD_ID "Check the build"`. A linked child can look up its
parent with `weft read`. Its briefing includes the source ID. Use the current `--turn` label
when supplied. To copy a conversation up to a reply, use **Fork** in the client.

## Work on another machine

Ask the main agent in a live thread to use another paired machine. Both
daemons must be online and outside isolation. Use the existing Worker
connection. No SSH setup or new pairing is needed. Follow each operation
in the source thread on desktop or mobile.

```sh
weft machines
weft projects --machine Birch
weft exec Birch --project Workshop -- git status --short
weft create --machine Birch --project Workshop --title 'Check build'
```

Use a name or ID. If names collide, use the ID from the listing. Include
`--turn` before the subcommand only when Weft supplies it for this prompt.
Machine discovery includes offline peers. Project listings and thread
creation run directly on eligible paired machines. Specify `--project` for
each remote command. Arguments after `--` are separate values.
To use shell syntax, explicitly invoke the destination shell.

- `weft exec` runs directly between paired, non-isolated machines with
  the destination daemon’s OS permissions. A program can access files
  outside the project and use the network. Keep credentials out of commands.
- Creation requires a project. Use `--harness` to select a CLI
  on the destination. The destination resolves provider names locally.
  Remote creation uses the registered directory and does not accept
  `--worktree`. By default it prefers the same CLI and uses the last
  selection on the destination. Update the Worker and both daemons to
  0.1.29 or later. Older versions use the destination's native login.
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
A clock in the sidebar indicates a wake. Pause bars inside it mean that
all plans are paused. Open the schedule to check the details.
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

The toolbar groups **Wakes** for the active thread
with the project tools and **Layout**. Split the active pane to the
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
- **HTML prototypes.** Select **运行** on a trusted single-file preview.
  Try its controls and animations. While running, Weft checks for file
  changes every 2.5 seconds. New contents restart the prototype. Select
  **停止**, switch to source or hide the file to end the run.
- **Video.** Open an MP4 or WebM up to 20 MiB. Check transfer progress
  in the viewer. After verification, play the local copy or download it
  even if the device cannot decode the video. Switching tabs pauses playback.
- **Documents.** Preview Markdown, images, PDF, HTML, DOCX,
  XLSX and PPTX. Scroll through a PDF or enter a page number to jump.
  With an updated daemon, PDFs of 512 KiB or larger show
  transfer progress before the first page opens. A cached copy opens
  while Weft checks for changes. Choose Download and select a destination
  in the system dialog. A cached copy can be saved while offline.
  Wait for confirmation. See [preview limits](limits.md).

## Code review

Open **Files → Git** for the working tree, branches and commit history.
The log separates commits unique to the selected branch from those already
in the review target. Choose a commit to see its message, patch or files. Compare against a branch
for the net change. The review header counts added and removed lines
across the entire comparison, excluding binary files. The patch tree
groups files by directory.

1. Choose unified or side-by-side diff. Markdown wraps in both views
   without changing source line numbers. Expand up to 20 lines above or
   below a hunk at a time. Select code normally. Hold Space and drag to pan.
2. Select lines in the file or patch. Add a comment, check the target
   thread and press Shift+Enter. The comments list links to the discussion.
3. Mark reviewed files and choose **Finish review**. Next time, use
   **Since last review**. Compare the whole branch if the commit is gone.

Git shows tracked and ordinary untracked files. The latest turn's summary
collects edits the agent reported outside Git's view, including files ignored
by `.gitignore`, `.git/info/exclude` or global Git excludes and changes outside
the repository. Without Git it includes all reported edits. A shell command
that reports no file edits contributes no patch to the summary.

| In the read-only viewer | Action |
| --- | --- |
| Ctrl/Cmd+F or `/`, then `n` or `N` | Find in file, next or previous |
| Ctrl/Cmd+click or `gd`, `gr` | Request a definition or references |
| Ctrl+O, Ctrl+I | Navigate back or forward |
| `h j k l`, `w b e`, `0 ^ $` | Move by character, line, word or line boundary |
| `gg`, `G`, `42G`, Ctrl+U/D | First, last, specified line or half a screen |

Scroll through a diff without switching pages. The arrows in the header
jump between changes. Tab to the diff. Use ↑ and ↓ to select a line, ← and → to switch
between the old and new sides, and Enter to open that revision.
Ctrl/Cmd+click, `gd` or F12 jumps to a unique definition.
On touch screens, use the definition button. [Language servers](setup.md#language-servers)
can follow symbols across the working tree. In an older revision Weft
checks the syntax of that file at that revision. If a definition is ambiguous or
missing, use the offered search to inspect name matches in the source or
find occurrences in the patch.

Open **Terminal** on the right. Select a machine and a starting directory,
then press **+** or resume a shell shared with your other clients. The stop button sends Ctrl+C to
the current command. The trash button ends the shell. Copy or
paste with the buttons, Ctrl+Shift+C/V or Cmd+C/V on Mac. Without a
selection Ctrl+C can interrupt a job. Ctrl/Cmd+click opens a link.
Check multiline pastes. Restarting the daemon ends its terminals.

On a phone, Search and Files sit beside the title. Open the grid for
wakes, instructions, terminals and other open panes.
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

Select **Check quota** for an engine in machine settings or beside the
native login in the thread form. Refresh to get a new snapshot, including
reset times in your local time zone when available. These are plan limits,
separate from token usage. An older CLI or an account without reported
limits may have no reading. Saved providers do not use the native quota.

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
  Claude Code. Its personal skills and commands come from
  `~/.claude/skills` and `~/.claude/commands` or the active
  `CLAUDE_CONFIG_DIR`. Local Claude sessions use auto memory by default.
  Antigravity also looks in `~/.gemini/antigravity-cli/skills`,
  `~/.gemini/config/skills` and `~/.gemini/skills`. In a project, Weft
  looks for `.agents/skills` and `.agent/skills` up to the checkout root.
  Built-in, project and separately installed skills keep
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
the next turn with Codex or Antigravity (at least 32,768 tokens) or
Claude Code (at least 100,000). The CLI controls timing. Older Antigravity
versions may ignore this request. A smaller limit only warns, and no
setting can enlarge the model window.

## Moving a project between machines

For one thread, choose **Copy to another machine** in its menu. Pick an
existing project to copy the discussion, attachments and available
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

Archive a finished thread to keep its messages and files available
for reading. An `@` reference still gives read-only access to its session
index and, for remote mentions, its conversation text. An archived
thread cannot receive instructions or run a schedule. Restore it to continue.
Review held messages and schedules explicitly.

Permanent deletion in the archive removes messages.
It leaves the native conversation in the CLI. Weft cleans up only unused, clean managed
checkouts with merged work.
