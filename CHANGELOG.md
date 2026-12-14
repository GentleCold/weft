# Changelog

What changed in each Weft release, newest first.


## 0.1.5 - 2026-12-14

### Features

- **release**: Ship an unsigned arm64 IPA for iPhone and iPad

### Fixes

- **app**: Offer updates when the hub refuses an older app
- **core**: Prefer Weft routes and read models through an online machine
- **release**: Pass the archived app to lipo before the architecture list
- **release**: Align the iOS bundle version with the release tag

## 0.1.4 - 2026-12-14

### Features

- **app**: Avatars as patterns, icons of one weight, times shown on demand
- **core**: Terminals on a session's machine, model requests through another machine

## 0.1.3 - 2026-12-13

### Features

- **app**: Polish the session view, the message box, the viewer and the lists
- **app**: Projects, attachments, search, sub-agents and weak links
- **core**: One directory per installation, QR codes read in the page

### Fixes

- **core**: Keep the data directory to its owner

## 0.1.2 - 2026-12-12

### Features

- **core**: Learn of new releases and update with `weft-hub update`
- **app**: Show a new release and update from the settings
- **hub**: Print the Cloudflare rule that fences the relay

### Fixes

- **app**: Say when a pairing code is spent, and open folders in the panel's tree

### Refactoring

- **core**: Give shared code one home across the crates and the app

### Documentation

- **readme**: Describe how each part is updated
- **readme**: Keep the README short and move the rest into docs

## 0.1.1 - 2026-12-12

### Features

- **core**: Reach the relay through an HTTP proxy
- **app**: Draw diagrams in Mermaid's forest theme

### Fixes

- **app**: Show no frame around a field that has the focus

## 0.1.0 - 2026-12-12

### Features

- **core**: Add the hub, the daemon and the client app
- **core**: Add queues, questions, worktrees, notifications, forks and split panes
- **core**: Pair by code, go back in a session, and a rail of the user's messages
- **app**: Draw avatars as pattern tiles and ship the mono font
- **app**: Show the command that adds a machine, and the versions
- **relay**: Add the relay, a Cloudflare Worker that joins two sides
- **core**: Reach the hub and machines through a relay, encrypted end to end
- **core**: Connect only through the relay
- **hub**: Replace the token with `weft-hub token --new`

### Fixes

- **common**: Log to stderr, in plain text unless it is a terminal

### Documentation

- **readme**: Describe 0.1.0 and the project rules
- **readme**: List the release files and how to keep the hub and daemon running
- **readme**: Describe the relay, how to deploy it and what it sees
- **readme**: Describe the relay-only setup, its security and its limits
- **setup**: Add setup steps written for an agent
