# Changelog

What changed in each Weft release, newest first.


## 0.2.0 - 2026-12-12

### Features

- **relay**: Add the relay, a Cloudflare Worker that joins two sides
- **core**: Reach the hub and machines through a relay, encrypted end to end
- **core**: Connect only through the relay
- **hub**: Replace the token with `weft-hub token --new`

### Documentation

- **readme**: Describe the relay, how to deploy it and what it sees
- **readme**: Describe the relay-only setup, its security and its limits
- **setup**: Add setup steps written for an agent

## 0.1.0 - 2026-12-12

### Features

- **core**: Add the hub, the daemon and the client app
- **core**: Add queues, questions, worktrees, notifications, forks and split panes
- **core**: Pair by code, go back in a session, and a rail of the user's messages
- **app**: Draw avatars as pattern tiles and ship the mono font
- **app**: Show the command that adds a machine, and the versions

### Fixes

- **hub**: Lead a pairing code to an address other devices reach
- **common**: Log to stderr, in plain text unless it is a terminal

### Documentation

- **readme**: Describe 0.1.0 and the project rules
- **readme**: List the release files and how to keep the hub and daemon running
