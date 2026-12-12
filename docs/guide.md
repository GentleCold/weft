# Using Weft

What a session can do, how your devices stay in step, and what a bot's
permission mode means. The app's interface is in Chinese; this page names
its buttons by what they mean.

## In a session

- **The message box.** What you type is Markdown, and the box shows it as it
  will read while every character stays where you typed it: bold, code, a
  heading, a list with its dots. Enter sends; Shift+Enter starts a new line
  and carries a list on. On a phone Enter is a new line and the button
  sends. Typing `/` on an empty line lists the commands of the agent and the
  skills that are on: the arrow keys move, Enter or Tab takes one.
- **Queue.** A message sent while the agent works waits in a queue above the
  message box. When the turn ends well, the oldest queued message starts the
  next one. A queued message can be withdrawn, or sent at once, which stops
  the running turn. After a failed or stopped turn the queue waits for you.
- **Questions.** When the agent asks (Claude Code's `AskUserQuestion`,
  Codex's user-input request), the session shows a form: pick options or
  type an answer.
- **Side questions.** `/btw <question>` asks a copy of the conversation. The
  answer appears above the message box, on every device, until you dismiss
  it; the running turn is not interrupted and the conversation keeps no
  record of it. Claude Code and Codex.
- **Under the last answer.** Once a turn is over, a line under it copies
  the answer, forks the session, and names the model and how much of the
  context the conversation takes.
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
  `/compact` or `/context`, is passed to it. Claude Code's output is shown
  in the session.
- **Rendering.** Markdown, highlighted code, math (`$..$`, `$$..$$`) and
  Mermaid diagrams.
- **Steps.** The thoughts and tool calls of a turn show while the agent
  works. Once it has moved on they read as one line that counts them, such
  as two commands run and one edit, with the failed ones counted apart; a
  click opens them again.
- **Images and files.** When the agent refers to a file on its machine by
  absolute path, an image is shown in place and any other file opens in a
  viewer, with a download button. Images from the web are shown as links.
- **Changes.** A file edit shows its diff with line numbers. Each finished
  turn lists the files it changed.
- **Directories and worktrees.** A session starts in its bot's directory, or
  in one you name, and stays there. It can also get a git worktree of its
  own: the machine checks a branch out under `.weft/worktrees/` in the
  repository, so several sessions can change one repository at the same
  time. Deleting the session removes the worktree if nothing in it is
  uncommitted, and the branch if nothing on it is unmerged.
- **Workspace panel** (the button at the right of the title bar; with
  panes side by side, of the last pane's):
  the files the session changed, the images and files the agent handed over,
  the directory tree, git status and recent commits with their diffs, and
  the skills and plugins the CLI loads. Plugins of Claude Code and
  Antigravity and skills of Codex can be switched on and off there.

## Across devices

- **Same state.** Bots, sessions, status and unread marks come from the hub.
  A session's items, its queue, its side question and the text typed into
  its message box come from its daemon. Every device shows them alike: type
  half a message at your desk and finish it on your phone.
- **Read means seen.** A session whose turn ended, failed or waits for your
  answer is marked unread until someone looks at it. Looking takes the
  session on screen, the window in front and a touch or keypress within the
  last two minutes. A window left open with nobody at it reads nothing.
- **Notifications.** The hub decides which device tells you about such a
  session. While you are at a device, only that device shows a notification,
  and none if the session is the one you are looking at. While you are at no
  device, every device shows one. A turn that ends only to start the next
  queued message raises nothing.
- **Push address.** A phone's system may freeze the app, and a frozen app
  hears nothing. With a push address set in settings, the hub also posts the
  notice there while you are at no device. It speaks
  [ntfy](https://ntfy.sh)'s format (a `POST` with the text as the body and
  the title in a `Title` header), so the address of an ntfy topic works as
  it is: subscribe to the topic in the ntfy app on the phone. Whoever knows
  the topic can read the notices, so give it a long random name.

## Bots and permission modes

A bot is a machine plus a CLI plus a default directory and launch options
(model, permission mode, environment). A bot can have any number of
sessions. The ⋯ menu of a bot starts a session in another directory or in a
new worktree. A new bot gets one of 16 avatars, the least used one.

| Mode | Claude Code | Codex | Antigravity |
| --- | --- | --- | --- |
| Ask | asks before edits and commands | asks before anything untrusted, writes limited to the workspace | asks |
| Auto edit | edits allowed, the rest asks | asks on request, writes limited to the workspace | edits allowed |
| Full | never asks | never asks, no sandbox | never asks |

New bots default to Full, so a session does not stall on a prompt nobody
sees.
