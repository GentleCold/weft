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
- Antigravity (ACP) has no questions, no side questions, no forks and no
  going back, and is not told how to hand over files.
- A session cannot be forked in the middle of a turn, or while its machine
  is offline. A fork of a session whose turns all ran on an earlier version
  copies the CLI's conversation as it stands when the fork gets its first
  message.
- Going back does not undo what the agent did to files. A session cannot go
  back in the middle of a turn, nor to before a message sent on an earlier
  version, which kept no record of where the conversation stood.
- Only the phone app scans a QR code; a desktop takes the code as text.
- Panes share the width equally and cannot be resized. A phone shows one,
  and no ticks at the side.
- You cannot attach images or files to a message yet.
- Deleting a session while its machine's daemon is not running leaves the
  session's worktree on disk.
- A file larger than 8 MiB is not transferred to the client.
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
