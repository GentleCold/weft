# Limits

What does not work yet, and what has not been tested.

- Everything depends on the relay. While Cloudflare or the way to it is
  down, nothing connects, even between two parts on one machine. Sessions
  keep running on their machines and show again when the connection is
  back.
- Every frame takes the way through the nearest Cloudflare location, also
  between a hub and a daemon on the same machine.
- A deployed relay has been run with the hub and a daemon on Linux and the
  client in a browser. How much it adds to each message has not been
  measured, and the Windows, macOS and Android apps through it are
  untested.
- The fence, the Cloudflare rule of `weft-hub fence`, has been run against
  a stand-in for Cloudflare on one machine: a hub, two daemons and three
  clients passed it, and requests outside the room were refused. It has not
  been run on Cloudflare itself.
- The app does not use the system's proxy settings to reach the relay.
  Its device needs a route to the relay, or a proxy that takes all of the
  device's traffic (a VPN, or TUN mode).
- The desktop app's own update has not been run on a real Windows or macOS
  machine yet, and neither has `update` on those systems; on Linux it was
  run against a stand-in release server. The Android app cannot install a
  release by itself.
- A daemon restart ends the turn that was running. The session itself
  survives: its items are stored, and the next prompt resumes the CLI's own
  session.
- A terminal ends when its machine's daemon restarts, and what ran in it
  ends with it: start what has to outlive that under `tmux` or `nohup`. A
  machine runs at most 16 terminals.
- A device that opens a terminal gets the last 1 MiB of what it wrote. That
  may begin in the middle of a screen a program painted; the program draws
  itself again at the next key or change of size. What you type shows
  when the shell has echoed it, a trip through the relay later.
- A program that asks the terminal something (where the cursor is) is
  answered by the device whose keyboard is in the terminal, and by none
  while no device has it there. A program that reads the mouse in the old
  encoding gets no clicks; the SGR encoding works.
- The terminal has been run with the daemon on macOS and the client in a
  desktop browser, also at a phone's screen size with touch. The daemon
  on Linux and on Windows (ConPTY), the desktop apps, and the Android app
  with its on-screen keyboard and input methods are untested.
- Model requests that leave through another machine: a request is at most
  32 MiB, only plain HTTP requests pass (no WebSocket), and a turn fails
  when the other machine is offline; it is not kept for later. The hub
  still reads the model list itself. On one machine with a relay beside
  it, a small request took 1.1 ms longer through the other daemon (median
  of 30, 1.7 ms against 0.6 ms) and 20 MB went there and back in 0.27 s;
  through a deployed relay it has not been measured. A turn of Claude Code
  was run this way; Codex and Antigravity were not.
- Antigravity (ACP) has no questions, no side questions, no forks and no
  going back, no thinking effort to set, and is not told how to hand over
  files. It reports the length of the conversation, not cached or written
  tokens.
- The share of cached tokens is what the provider reports; one that reports
  none shows none.
- A session cannot be forked in the middle of a turn, or while its machine
  is offline. A fork of a session whose turns all ran on an earlier version
  copies the CLI's conversation as it stands when the fork gets its first
  message.
- Going back does not undo what the agent did to files. A session cannot go
  back in the middle of a turn, nor to before a message sent on an earlier
  version, which kept no record of where the conversation stood.
- Only a phone scans a QR code, with its back camera; a desktop takes the
  code as text.
- A phone shows one pane.
- Going back to before a message returns its text to the message box, not
  its attachments.
- Deleting a session while its machine's daemon is not running leaves the
  session's worktree on disk.
- A file larger than 20 MiB is not transferred, to the client or from it.
- The search of messages covers what you and the agents wrote, not what
  tools printed, and only the machines that are online. It names the 100
  newest messages, the search of code 200 lines.
- The CLI's own sessions are listed for the project's directory as the
  CLI names it, the 100 newest; Antigravity's are not read. A session
  opened from one shows the text of the messages, not the pictures sent
  with them, and what a sub-agent did only as the call that started it.
  What is said in the terminal after it was opened reaches the agent but
  not the session's list: delete the session and open the conversation
  again to read it anew.
  Whether the CLI can go on from a conversation begun under another
  provider is up to that provider.
- What a sub-agent does is shown for Claude Code. A sub-agent of Codex or
  Antigravity shows as the one call that started it.
- The memory tab lists the files a CLI reads by where they are kept, not
  by asking the CLI which of them it loaded. Antigravity's are listed by
  the names it is known to look for.
- Of the commands written for a CLI, Claude Code's are listed and offered
  in the message box. Codex's saved prompts are not: its terminal expands
  them, and Weft does not talk to Codex through its terminal.
- A message that waits for its machine goes out while its session is on
  screen, or the next time it is opened: the app does not go through
  sessions on its own to send what waits in them.
- What a device keeps of its sessions has no encryption of its own beyond
  what the system gives the app's storage, and the search does not look in
  it while a machine is out of reach.
- The browser's own page search does not find text in the turns of a long
  session that are not on the page. The search (Ctrl K) does.
- How scrolling up a long session feels under a finger, with the page
  added to while it moves, has only been run in a desktop browser at a
  phone's screen size.
- The Android app keeps no connection once the system freezes it, so on a
  phone the push address is what tells you about a session. Only ntfy's
  format is supported.
- A notification on Windows and macOS does not open its session when
  clicked, and stays after the session was read on another device.
- The hub and the daemon have only been run on Linux so far. Their macOS
  and Windows builds, and the daemon's handling of the CLIs there, are
  untested.
- The macOS app is not notarized and the Windows installer is not signed
  (see the [downloads](setup.md#downloads)). There is no build for Intel
  Macs.
- Without a signing key in the repository secrets, each Android release is
  signed with a new key and cannot update an installed app (see
  [AGENTS.md](../AGENTS.md), Releases).
- Light theme only, and the interface text is Chinese.
