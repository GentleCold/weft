# Using Weft

What a session can do, how your devices stay in step, and what agents
can do on a machine. The app's interface is in Chinese; this page names
its buttons by what they mean.

## One personal Hub

Each client connects to one Hub. Enter the Worker domain separately
from the invitation. The first client is the only approver. Use it to
compare the six digits and approve new devices, revoke peers or transfer
trust to another paired client. The recipient must accept within five
minutes. Transfer before uninstalling. Existing local connections remain
available for export while moving to the Worker.

## Organizing a machine

Within a machine, bots are grouped by agent. Each directory can use any
of them. Hold Ctrl while dragging the directory handle with a mouse,
drag it directly on touchscreens, or focus it and press Up or Down.
The order stays with that machine across devices. Deleting a session, bot or
project moves it to the recycle bin. Restore it there, or confirm permanent
removal. A deleted bot or project hides all its sessions; restore both if
both were deleted. A separately deleted session stays in the bin. Permanent
removal includes those sessions, but never the original project directory.
Only then can the last reference release a clean worktree and a merged
Weft branch. Stop running sessions before deleting them.

**Empty recycle bin** shows how many projects, bots and distinct sessions
will be permanently removed across machines. Restoring or deleting something
on another device invalidates an open confirmation. Unsent local messages
remain available to copy or withdraw.

### Moving a project between machines

In project settings, select the project root or one session worktree.
Choose a **new directory** on another machine on the same hub. Wait for
turns and draft sync to finish and pause other writers. Keep the app open.
The app streams files and history between two encrypted daemon connections.
Only index records go to the hub. Keep the source until you verify the copy.

With **Include sessions** selected, match each source bot to a bot for the
same CLI on the destination. The copy includes archived sessions, drafts,
queues, attachments and available native histories for these Weft sessions.
Check the preview for missing histories. A conversation may still be readable
even if its CLI cannot resume it. The recycle bin and independent CLI sessions
are excluded. To include a terminal conversation, import it into Weft first.

All copied sessions use the selected snapshot in the new directory and the
destination bots' models and credentials. Check permissions before resuming.
Other worktrees and bot settings stay on the source. Files are read one at
a time. Keep a separate backup for recovery after power loss.

Git roots include local branches, tags, HEAD and current files, not remotes,
hooks, stashes, other checkouts or a separate staging area. Staged edits
survive only as present in the working files. Git ignores untracked files
matched by its exclude rules, even when the selected folder is a subdirectory
of a repository. A subdirectory does not carry the parent repository's history.
Ordinary folders copy regular files, not nested
repositories. Links, empty directories, dependency caches, `.weft`, `.env*`
and common key files are omitted. Omitted tracked files, including links, show
as deletions in the destination working tree. Check them before committing.
This is not secret detection: other files
and **the entire selected Git history** may contain secrets. Only transfer
to a trusted machine. Reconfigure remotes and credentials there.

Snapshots are limited to 8 GiB and 200,000 files. Individual files
over 100 MiB are skipped. A history containing excluded paths or large
blobs, or too large to inspect, can be omitted as a whole. Provide free temporary
space on both machines, including room to restore the destination. Keep the
dialog open to retry a dropped connection within ten minutes of inactivity.
Closing before verification cancels the transfer. Once verification starts,
the destination may finish even if the app disconnects. For a copy with
sessions, reopen **Connection and updates** on the same client and retry
registration under **Pending project transfers**. It checks the target
directory, both snapshot digests and the saved session mapping. Keep the
pending record until you verify the result. Adding the folder manually
only registers files. For a files-only copy, check the new directory and
add it manually if needed.

## In a session

Concurrent draft edits never silently overwrite a different saved revision.
If two devices have different unsent messages, choose which draft to keep.
When another device clears the box, local typing and attachments continue
syncing without an empty conflict prompt.
If withdrawal fails, the message stays visible. Retry before closing the app:
the device may still hold the old outgoing message.

- **The message box.** Enter starts a line, Shift+Enter or the send button
  sends. On desktop type jk to leave insert mode and i to resume typing.
  Up on the first line recalls up to ten sent messages with attachments.
  Down returns to the saved draft. The copy button on a sent message
  preserves attachments for pasting into Weft on the same machine.
  Heading marks stay in the source and disappear in the preview.
  Tab indents a list item and Shift+Tab moves it out. Typing `/` on an
  empty line lists the commands of the agent, the
  skills that are on and, with Claude Code, the commands written for it
  (yours, the project's and those of its plugins): the arrow keys move,
  Tab takes one.
- **Model and effort.** Select the model in the bot settings, type an exact
  model ID or use the CLI default. Changing it applies to that bot's next
  turns. Choose effort under the message box. Each session keeps its own
  setting. A new session or import inherits the last level explicitly chosen
  for this bot on any device. Forks inherit the source session's level.
  Initial levels are `high` for Claude Code and `xhigh` for Codex. Antigravity
  has no effort control. On upgrade, sessions of the same bot with different
  model selections get separate bots so their choices survive.
- **Persistent effort and goals.** Codex offers `persistent` as an effort
  level when supported by the installed CLI and model. For an ongoing task
  enter `/goal` followed by the objective. Use `/goal` alone for status.
  Stopping an active Codex goal also pauses it. `/goal resume` resumes it
  and `/goal clear` removes it. Claude Code handles its own `/goal` command.
  Antigravity has no equivalent control in Weft.
- **Times.** Every message of yours carries the time it was sent, and the
  bot's name the time it began to answer. A time shows while the pointer is
  over the message or the answer, and on a phone once it is tapped.
- **Attachments.** The clip in the message box picks pictures and files to
  send along with a message; a copied picture can be pasted, and files can
  be dropped on the session. A file goes to the session's machine as soon as
  it is chosen (20 MiB at most). It appears at the caret and is selected
  with the text, including by Ctrl+A or Cmd+A. Copy and paste in the same
  window on the same machine keeps mixed content in order. Other apps
  receive plain text with the filenames. Uploaded files follow the
  draft across devices. The agent sees small images directly and gets a
  path for other files. Files remain while referenced by a message, queue
  or draft. On startup the daemon clears unreferenced uploads over a day old.
- **Queue.** A message sent while the agent works waits in a queue above the
  message box. When the turn ends well, the oldest queued message starts the
  next one. Edit removes that message from the queue and appends it
  to the shared draft with its attachments. Send it again when ready. Move a message to the front without
  interrupting the agent. **Stop** pauses the queue. **Stop and insert**
  interrupts just the current turn and starts the selected queued message or
  the draft instead. After a failed turn the queue waits for you.
- **Delivery.** The daemon commits a prompt or queue change before confirming
  it. A refused message stays on this device to retry, copy or withdraw.
  If the connection drops or the app closes before confirmation, a message
  missing on reconnect may already have been withdrawn or rewound on
  another device. Check before retrying it manually. Messages left on a
  device by 0.1.5 also need this check: the old format did not distinguish
  an offline message from one already sent.
  A delayed insertion never interrupts a different turn. Retrying it after
  that turn has ended sends it as an ordinary message.
- **A machine out of reach.** A message can be sent all the same. It waits
  above the message box, marked as waiting to go out, and goes out by
  itself once the machine answers again; until then it can be withdrawn. It
  is kept on the device, so it also waits through a restart of the app and
  goes out when its session is next opened.
- **Long sessions.** The page holds a part of a long session: its last
  turns, and the turns before them as you scroll up. A message reached from
  the search or the rail comes with the turns around it. The button above
  the message box goes back to the end.
- **Questions.** When the agent asks (Claude Code's `AskUserQuestion`,
  Codex's user-input request), the session shows a form: pick options or
  type an answer.
- **Side questions.** `/btw <question>` asks a copy of the conversation. The
  answer appears above the message box, on every device, until you dismiss
  it; the running turn is not interrupted and the conversation keeps no
  record of it. Antigravity requires a CLI that supports ACP session forks.
- **Under each completed reply** you can copy the text, see the time and
  available usage, and fork at the end of that turn. Historical forks
  require a native checkpoint. A missing checkpoint cannot be substituted
  with a later point.
- **Forks.** The fork button on that line makes a second session of the
  same bot that starts with a copy up to the chosen turn.
  From there the two go their own ways: neither hears what the other is
  told. The fork works in the same directory, and in the same worktree if
  the session has one. In the list a fork stands under the session it was
  forked from, one step in, and a fork of a fork one step further.
  If Claude Code has no exact fork point after import or compaction, send
  another message and wait for a reply before forking.
- **Deleting.** The bin on a session's row in the list (under the pointer)
  or Move to recycle bin in the session menu.
- **Going back.** The arrow beside one of your messages (under the pointer,
  or after a tap on the message) takes the session back to before it: that
  message and everything after it leave the session and the CLI's
  conversation. Its text and files return to an empty message box. Files the agent
  changed stay as they are. Claude Code and Codex.
- **Your messages at the side.** Once a session holds two of your messages,
  ticks run down the left edge of the conversation, one per message, the
  one in view longer. A tick under the pointer shows its message and how
  the answer starts; a click goes there. On a phone, slide a finger along
  the ticks: the message under it shows, and lifting the finger goes
  there. Sliding off to the side first leaves the conversation where it
  is.
- **Split panes.** Split right or below from the title bar. Ctrl+click
  (Cmd+click) opens a session in another pane. Hold Ctrl and drag a divider
  to resize it. Double-click to reset. The viewer can sit to the right or
  below. Layout stays on the device. Drag to select source or patch text.
  Write a comment and send it with the selected lines to the current
  session. Hold Space to pan code and diffs. Ctrl+B toggles the session list. Touch gestures work directly.
- **Slash commands.** A message that is a slash command of the CLI, such as
  `/compact`, `/context` or `/usage`, is passed to it. Claude Code's output
  is shown in the session.
- **Context compaction.** A marker stays in the conversation when the CLI
  reports compaction. Progress and completion share one line. The marker
  shows the trigger and token counts only when reported. An interrupted
  compaction is not counted as complete. Claude Code and Codex report
  boundaries; Antigravity needs a version that sends ACP compaction updates.
  Weft does not infer a boundary from a drop in usage or an agent's prose.
- **Rendering.** Markdown, highlighted code, math (`$..$`, `$$..$$`) and
  Mermaid diagrams.
- **Steps.** The thoughts and tool calls of a turn show while the agent
  works. Once it has moved on they read as one line that counts them, such
  as two commands run and one edit, with the failed ones counted apart; a
  click opens them again.
- **Sub-agents.** When a CLI identifies a child and its parent, the call
  that started it says what the sub-agent is at while it runs. Opened, the
  call shows what the sub-agent said and each tool it used, and under them
  its report.
- **Images and files.** When the agent refers to a file on its machine by
  absolute path, an image is shown in place and any other file opens in a
  viewer, with a download button. Images from the web are shown as links.
- **A closer look.** A click on an image or a diagram shows it alone, at a
  size that can be read. Ctrl-drag to move it. Scroll or pinch to change its
  size; a double click switches between the whole of it and its real size.
  `+`, `-` and `0` do the same from the keyboard. Esc, a click beside it or
  the phone's back button returns to the session.
- **Pictures.** Use the arrows, Left/Right keys or a horizontal swipe at
  fit size to browse pictures in a session, draft or folder. Pin a picture
  to the top of Workspace > Files. On a wide screen it also opens beside
  the conversation. Pins belong to this device and hub, and remember a
  path, not a copy of the image. Pin a draft picture once it has uploaded.
- **Git.** The Git tab compares the current working files under the
  session directory with `HEAD` (the empty tree before the first commit).
  Staged and unstaged edits that cancel out disappear. New, non-ignored
  files are included. In a shared directory this includes other writers.
  Click a file to load its current patch. Refresh after external edits.
  An edit step shows links to its untracked files as soon as the CLI
  reports changes. A final list groups all edits in the turn by file,
  including repeated edits. These counts describe the patches in order.
  Tracked files stay in Git. Outside Git, all reported edits appear.
- **Directories and worktrees.** Start from a directory to use it directly.
  Leave the branch blank for this default. Enter a branch to create a separate
  worktree. CLI imports use the selected directory. Permanently deleting the last session removes a clean checkout; local
  edits and unmerged commits are preserved. A detached checkout or one
  switched to a different branch stays in place.
- **Workspace panel** (the button at the right of the title bar; with
  panes side by side, of the last pane's):
  the directory tree, Git working files and recent commits with their diffs,
  the images and files the agent handed over, the
  extensions the CLI loads, and its memory. The extensions are its plugins
  and skills, the commands written for Claude Code, and the MCP servers
  the CLI is set up with: a field filters them by name, source or
  description, a click on a name opens what the extension says of itself
  (a plugin's README, a skill's or a command's own file), and plugins of
  Claude Code and Antigravity, skills of Codex and MCP servers of
  Antigravity can be switched on and off. An MCP server is listed by the
  program it is started as or the host it is reached at. Context separates user and project rules, indexes, long-term notes,
  session summaries and intermediate files. The last two groups start
  collapsed. Codex raw notes and merge diffs are not finished memories.
  Claude Code's memory index is separate from its topic files. Antigravity
  lists readable rules and knowledge, not private binary history. These are
  discovered sources. The CLI decides what it loads for each turn.
- **Automatic memory.** Context shows the harness setting when available.
  With reading off, Weft skips saved notes, summaries and merge files.
  Instructions, rules, usage, skills and Weft's appended prompt remain
  available. Read-only mode still lists existing notes. Changing the
  setting in the CLI leaves the files on disk. Refresh Context after
  external changes. The panel refreshes when you save settings in Weft.
  Codex reports its defaults and project overrides when needed. Weft also
  checks Claude Code's auto-memory setting and environment override, and
  Antigravity's explicit native memory flag. If the setting is unknown or
  the machine uses an older daemon, only instructions and rules appear in the file list.
- **Git and code navigation.** Browse local and remote branches without checking
  them out. Open a commit to read its message, patch and snapshot. Click a
  diff line number to open that line, or a symbol in source to see likely
  definitions and references. Use the file list to move between patches.
  Search an open source file with Ctrl/Cmd+F, then Enter or Shift+Enter.
  Tree-sitter identifies declarations in supported source files. A daemon
  can opt into a local language server for a trusted working directory.
  Historical searches use the selected commit, never a running server.
  Ctrl-click or Cmd-click a symbol in code or a patch for its definition.
  In focused source use hjkl, gg, G, Ctrl+U/D, gd, gr, /, n, N and
  Ctrl+O for movement, jumps, references, search and returning.
  Rust, Python, C/C++ and shell support optional servers through absolute
  paths in WEFT_LSP_RUST, WEFT_LSP_PYTHON, WEFT_LSP_CPP and WEFT_LSP_SHELL.
  The viewer never applies edits.
- **Documents.** Open a PDF to page through it or zoom in. Read DOCX
  paragraphs, pictures and tables, browse PPTX slides, and switch sheets
  and pages in Excel, ODS, CSV and TSV files. For HTML, switch between a
  static preview and the source. See [preview limits](limits.md).
- **The viewer.** A file from the tree, a diff, a commit, a file the agent
  named and a line the search found open beside the session, each under a
  tab; up to 24 stay open. A tab shows again where it was left, a click
  on its cross or with the middle button shuts it, and the tree marks the
  file that shows. Drag the viewer's left edge to make it wider or
  narrower; a double click gives it half the room again. A window without
  the room for both shows the viewer over the session, and so does a
  phone: Esc or the back button returns to the session. Files are read
  there, not edited.
- **Terminals.** Open the terminal list next to a machine in the sidebar.
  Start in the home directory or a project, or resume one running shell
  with its last 1 MiB of output. Closing a tab or deleting a session does
  not kill a shell. Use the bin to end it; a shell that exited can restart
  in its tab. The daemon owns the shells and stops them when it exits.
  Use the local command field for lag-free editing; Enter sends the line.
  For passwords, completion and interactive programs, click the terminal
  itself. Paste with the toolbar or Ctrl+Shift+V (Cmd+V on Mac).
- **Desktop.** Closing the window hides it in the tray or menu bar. Click
  the icon to return. Right-click for Show or Quit. If the tray is not
  available, closing the window quits normally.

## Across devices

- **Same state.** Bots, sessions, status and unread marks come from the hub.
  A session's items, its queue, its side question and the text typed into
  its message box come from its daemon. Every device shows them alike: type
  half a message at your desk and finish it on your phone.
- **What a device keeps.** A device keeps the hub's lists and the sessions
  opened on it, the 60 used last. It shows them at once, before the hub or
  a machine has answered, and asks a machine only for what came after. They
  can be read with no connection at all. Unpairing the device removes them.
- **Sync progress.** A small indicator above the messages stays visible
  while the app catches up with a machine. Cached messages stay readable.
  On first opening a long session the latest messages appear first.
  While the app is visible, up to four recent sessions keep receiving
  incremental updates. Switching back reuses the subscription. Unread
  marks change only when a person views the session.
- **A slow link.** The time a message takes to the hub and back stands
  beside "Weft" above the list, marked from 600 ms on, and settings shows
  it for each machine the device talks to. A new title, a pin and the
  archive show at once and reach the hub when they can.
- **Read means seen.** A session whose turn ended, failed or waits for your
  answer is marked unread until someone looks at it. Looking takes the
  session on screen, the window in front and a touch or keypress within the
  last two minutes. A window left open with nobody at it reads nothing.
- **Notifications.** The hub decides which device tells you about such a
  session. While you are at a device, only that device shows a notification,
  and none if the session is the one you are looking at. While you are at no
  device, every device shows one. A turn that ends only to start the next
  queued message raises nothing. A notification says how the turn ended:
  the last thing the agent said, or what it asks. The device gets that line
  from the session's machine; the hub does not see it. Click a system
  notification to bring Weft forward and select its session where the
  platform delivers the click. A dialog in progress stays open first.

## Projects, bots and access

Each machine has its own bots and directories. Choose any bot in the same
space when starting a session in a directory. The session keeps both choices.

- **A new project** names a machine and a directory. You can rename it.
- **The list** folds machines, projects and bots independently on each device.
  Rename a machine in Settings to change its name on every device.
- **Pin** puts a session in its machine's pinned group with the project
  and bot named. Archiving unpins it. Use the pin in the session header,
  hover over a row, or long press the row on a phone.
- **Search** (the line under the title of the list, or Ctrl+F or Ctrl+K, Cmd+F or Cmd+K on a
  Mac) has two sides. *Messages* looks through what you and the agents
  wrote in every session of every machine that is online, whatever the
  case; a session whose title holds the words is listed at once. A click
  on a message opens its session at that message. *Code* looks through the
  directory of the session you are in: the names of its files and their
  lines, in a git checkout the files git does not ignore. A click on a
  line opens the file at that line. The search opens with what was looked
  for last.
- **The CLI's own sessions.** Use the history button beside the bot or
  open the CLI history in the new session dialog. Search across directories
  on that machine. A conversation from another directory or checkout is
  copied into the selected workspace, not moved. Availability and fidelity
  depend on the CLI's own history and fork support.
- **On a phone** the back button of the system closes what is open, one
  thing at a time: a picture, a file, a dialog, the workspace panel, the
  session. From the list it leaves the app. What a tool printed keeps its
  lines and scrolls sideways.
- A new bot gets one of 16 avatars, the least used one.
- **A machine that cannot reach the provider** sends the model requests of
  its agents out through a machine that can: in settings, under Machines,
  pick the machine they leave through. The agents still run on their own
  machine, with its files and its tools. The other machine's weftd only
  passes each request on to the provider and the answer back as it
  arrives, through the relay like everything else. One machine can be the
  way out of several; a machine others leave through leaves from itself.
  The provider in Weft takes priority over a bot's provider variables and
  Claude Code's local gateway settings. Without it, the CLI keeps its own settings.
  While the other machine is offline a turn fails at once and says why.

**Upgrade** the Worker, daemons and clients together for protocol 7.
Only exports from an existing Linux Hub use protocol 5 for control. All regular sessions, including existing ones, now run without
approval prompts or a Weft-imposed sandbox. Use a dedicated OS user for
untrusted projects. See [Security](security.md).

## Machine settings

Select a machine in Settings. Each installed agent has an **Open raw
settings** action. Edit the user file, then save to validate its syntax
and revision. Reload after external edits. The chosen bot can use a
different configuration directory.

**Cloud connections.** Type the Worker domain on each new client. The QR
code supplies only an invitation. On the trusted device, open Connection and
updates to revoke another device or turn
off project transfers and provider routing for a machine. Use a dedicated
machine for a bot that needs an independent environment. See
[security](security.md#dedicated-machines) and
[backup and recovery](setup.md#back-up-and-recover-a-space).


Select daily updates for all installed agents on a machine with one
checkbox. A mixed mark means only some are enabled. You can still change
an individual agent or check all versions without installing anything.


- Use the login button beside a CLI to sign in through its own terminal.
  Choose account authentication on a bot to bypass the shared API provider.
- Check versions per machine. Daily CLI updates are opt-in; Weft checks again
  after a restart and skips installations while a turn is running. Update the Worker with `cf`. Verify the signed daemon
  archive and restart the service. Update all peers together for protocol changes.
- Manage shared user skills under `~/.agents/skills` in Extensions. Turning a
  skill off moves it to `~/.agents/skills-disabled`; enabling it restores it
  and links it for Claude Code. At startup Claude bots also link existing
  shared skills under their own `CLAUDE_CONFIG_DIR`. Local names win conflicts.
  Project and bundled skills are separate.
  The next CLI process reads changes. Keep private skills out of the repo.
