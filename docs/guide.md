# Using Weft

What a session can do, how your devices stay in step, and what a bot's
permission mode means. The app's interface is in Chinese; this page names
its buttons by what they mean.

## In a session

- **The message box.** What you type is Markdown, and the box shows it as it
  will read while every character stays where you typed it: bold, code, a
  heading, a list with its dots. Enter sends; Shift+Enter starts a new line
  and carries a list on. On a phone Enter is a new line and the button
  sends. Typing `/` on an empty line lists the commands of the agent, the
  skills that are on and, with Claude Code, the commands written for it
  (yours, the project's and those of its plugins): the arrow keys move,
  Enter or Tab takes one.
- **Model, effort and permission.** The bar under the text names the
  model, the thinking effort and the permission mode of the session's next
  turns. They start as the bot's; a pick there holds for this session
  only, on every device, from the next turn on. A long list of models
  narrows as you type.
- **Times.** Every message of yours carries the time it was sent, and the
  bot's name the time it began to answer. A time shows while the pointer is
  over the message or the answer, and on a phone once it is tapped.
- **Attachments.** The clip in the message box picks pictures and files to
  send along with a message; a copied picture can be pasted, and files can
  be dropped on the session. A file goes to the session's machine as soon as
  it is chosen (20 MiB at most) and waits over the text until the message is
  sent. The agent sees a picture as a picture; any other file, and a picture
  of more than 3.5 MB, it is told the place of and reads itself. In the
  session a sent picture opens for a closer look and a file opens in the
  viewer. Files not sent yet show on the device that chose them only. The
  machine keeps a sent file until the last session that shows it is deleted,
  and drops one that was never sent after a day.
- **Queue.** A message sent while the agent works waits in a queue above the
  message box. When the turn ends well, the oldest queued message starts the
  next one. A queued message can be withdrawn, or sent at once, which stops
  the running turn. After a failed or stopped turn the queue waits for you.
- **A machine out of reach.** A message can be sent all the same. It waits
  above the message box, marked as waiting to go out, and goes out by
  itself once the machine answers again; until then it can be withdrawn. It
  is kept on the device, so it also waits through a restart of the app and
  goes out when its session is next opened. The daemon takes a message
  once, however often a bad link made the device send it.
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
  record of it. Claude Code and Codex.
- **Under the last answer.** Once a turn is over, a line under it copies
  the answer, forks the session, and says what the turn cost: how long it
  took, how long the conversation now is in tokens, what share of them the
  provider had cached, and how many tokens the turn wrote.
- **Forks.** The fork button on that line makes a second session of the
  same bot that starts with a copy of the conversation as it stands.
  From there the two go their own ways: neither hears what the other is
  told. The fork works in the same directory, and in the same worktree if
  the session has one. In the list a fork stands under the session it was
  forked from, one step in, and a fork of a fork one step further. Claude
  Code and Codex.
- **Deleting.** The bin on a session's row in the list (under the pointer)
  or Delete in the session's ⋯ menu.
- **Going back.** The arrow beside one of your messages (under the pointer,
  or after a tap on the message) takes the session back to before it: that
  message and everything after it leave the session and the CLI's
  conversation, and its text returns to the message box. Files the agent
  changed stay as they are. Claude Code and Codex.
- **Your messages at the side.** Once a session holds two of your messages,
  ticks run down the left edge of the conversation, one per message, the
  one in view longer. A tick under the pointer shows its message and how
  the answer starts; a click goes there. On a phone, slide a finger along
  the ticks: the message under it shows, and lifting the finger goes
  there. Sliding off to the side first leaves the conversation where it
  is.
- **Side by side.** Split right in the same menu opens a pane beside the
  session; the next session you pick in the list fills it.
  Ctrl+click (⌘+click) on a session opens it in a pane of its own. The
  window shows as many panes as fit and brings the rest back when it
  widens; the workspace panel follows the pane you are in. Drag the line
  between two panes to give one more of the width; a double click on it
  makes all panes equal again. The layout belongs to the device.
- **Slash commands.** A message that is a slash command of the CLI, such as
  `/compact`, `/context` or `/usage`, is passed to it. Claude Code's output
  is shown in the session.
- **Rendering.** Markdown, highlighted code, math (`$..$`, `$$..$$`) and
  Mermaid diagrams.
- **Steps.** The thoughts and tool calls of a turn show while the agent
  works. Once it has moved on they read as one line that counts them, such
  as two commands run and one edit, with the failed ones counted apart; a
  click opens them again.
- **Sub-agents.** When Claude Code hands work to a sub-agent, the call
  that started it says what the sub-agent is at while it runs. Opened, the
  call shows what the sub-agent said and each tool it used, and under them
  its report.
- **Images and files.** When the agent refers to a file on its machine by
  absolute path, an image is shown in place and any other file opens in a
  viewer, with a download button. Images from the web are shown as links.
- **A closer look.** A click on an image or a diagram shows it alone, at a
  size that can be read. Drag to move it; scroll or pinch to change its
  size; a double click switches between the whole of it and its real size.
  `+`, `-` and `0` do the same from the keyboard. Esc, a click beside it or
  the phone's back button returns to the session.
- **Changes.** A file edit shows its diff with line numbers. Each finished
  turn lists the files it changed.
- **Directories and worktrees.** A session works in its project's
  directory and stays there. It can also get a git worktree of its own (the
  ⋯ menu of a bot): the machine checks a branch out under `.weft/worktrees/`
  in the repository, so several sessions can change one repository at the
  same time. Deleting the session removes the worktree if nothing in it is
  uncommitted, and the branch if nothing on it is unmerged.
- **Workspace panel** (the button at the right of the title bar; with
  panes side by side, of the last pane's):
  the files the session changed, the images and files the agent handed over,
  the directory tree, git status and recent commits with their diffs, the
  extensions the CLI loads, and its memory. The extensions are its plugins
  and skills, the commands written for Claude Code, and the MCP servers
  the CLI is set up with: a field filters them by name, source or
  description, a click on a name opens what the extension says of itself
  (a plugin's README, a skill's or a command's own file), and plugins of
  Claude Code and Antigravity, skills of Codex and MCP servers of
  Antigravity can be switched on and off. An MCP server is listed by the
  program it is started as or the host it is reached at. The memory is the files the CLI reads
  before a conversation: the instructions you wrote for every project,
  those of this project, and what the agent noted down itself. A click
  opens one.
- **The viewer.** A file from the tree, a diff, a commit, a file the agent
  named and a line the search found open beside the session, each under a
  tab; up to twelve stay open. A tab shows again where it was left, a click
  on its cross or with the middle button shuts it, and the tree marks the
  file that shows. Drag the viewer's left edge to make it wider or
  narrower; a double click gives it half the room again. A window without
  the room for both shows the viewer over the session, and so does a
  phone: Esc or the back button returns to the session. Files are read
  there, not edited.
- **A terminal.** "Terminal" in a session's ⋯ menu, or Ctrl+`, opens a
  shell on the session's machine, in the session's directory, under a tab
  of the viewer. It is the shell you log in with there, started as a
  terminal of that machine starts it. The shell belongs to the machine: it
  runs on when its tab or the app is closed, and every device that opens
  the session's terminal has the same shell, with the last of what it
  wrote (1 MiB). The + in its bar starts one more, the bin ends the shell
  and what runs in it, and a shell that exited is started again in its
  tab. Deleting the session ends its terminals. The shell is as large as
  the device you typed on last shows it. Ctrl+Shift+C copies what is
  selected and Ctrl+Shift+V pastes (Cmd+C and Cmd+V on a Mac). On a phone
  a row of keys under the terminal has Esc, Tab, Ctrl and the arrows; Ctrl
  holds for the next key. The agent does not see the terminal, and nothing
  in it becomes part of the session.

## Across devices

- **Same state.** Bots, sessions, status and unread marks come from the hub.
  A session's items, its queue, its side question and the text typed into
  its message box come from its daemon. Every device shows them alike: type
  half a message at your desk and finish it on your phone.
- **What a device keeps.** A device keeps the hub's lists and the sessions
  opened on it, the 60 used last. It shows them at once, before the hub or
  a machine has answered, and asks a machine only for what came after. They
  can be read with no connection at all. Unpairing the device removes them.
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
  from the session's machine; the hub does not see it.
- **Push address.** A phone's system may freeze the app, and a frozen app
  hears nothing. With a push address set in settings, the hub also posts the
  notice there while you are at no device. It speaks
  [ntfy](https://ntfy.sh)'s format (a `POST` with the text as the body and
  the title in a `Title` header), so the address of an ntfy topic works as
  it is: subscribe to the topic in the ntfy app on the phone. Whoever knows
  the topic can read the notices, so give it a long random name.

## Projects, bots and permission modes

A project is a directory on a machine. A bot is a CLI with its launch
options (model, thinking effort, permission mode, environment) in a
project. A project can
have several bots, and a bot any number of sessions; all of them work in
the project's directory.

- **A new project** names a machine and a directory. The form lists the
  machine's directories as you type, and can copy the bots of another
  project. Machine and directory stay as they are; the name can change.
- **Deleting a project** deletes its bots and sessions. The files in the
  directory stay.
- **The list** folds a project at a click on its line (kept per device).
- **Pin** keeps a session first among its bot's sessions. **Archive** moves
  it behind the line "Archived" under its bot. Both are on the row under the
  pointer, in the menu a right click or a long press on the row opens, and
  in the session's ⋯ menu, and are the same on every device.
- **Search** (the line under the title of the list, or Ctrl+K, Cmd+K on a
  Mac) has two sides. *Messages* looks through what you and the agents
  wrote in every session of every machine that is online, whatever the
  case; a session whose title holds the words is listed at once. A click
  on a message opens its session at that message. *Code* looks through the
  directory of the session you are in: the names of its files and their
  lines, in a git checkout the files git does not ignore. A click on a
  line opens the file at that line. The search opens with what was looked
  for last.
- **The CLI's own sessions.** A conversation you began with Claude Code
  or Codex in a terminal, in the project's directory, can go on in Weft:
  "Open the CLI's own sessions" in a bot's ⋯ menu lists them, the newest
  first, under how each begins. A click opens one as a session of the bot:
  what was said and done in it is there, and what you say next goes on
  with that same conversation, so resuming it in the terminal later shows
  what was said in Weft. You can go back to a message of it, and fork it. Conversations Weft itself began, and
  those already open as a session, are not listed.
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

| Mode | Claude Code | Codex | Antigravity |
| --- | --- | --- | --- |
| Ask | asks before edits and commands | asks before anything untrusted, writes limited to the workspace | asks |
| Auto edit | edits allowed, the rest asks | asks on request, writes limited to the workspace | edits allowed |
| Full | never asks | never asks, no sandbox | never asks |

New bots default to Full, so a session does not stall on a prompt nobody
sees.
