<div align="center">

<img src="docs/design/logo.svg" width="96" alt="Weft">

# Weft

**Weft — Weave your thoughts into something real.**

A personal workbench for Claude Code, Codex and Antigravity.<br>
Windows · macOS · Android · iOS (self-signed)

English | [简体中文](README.zh-CN.md)

[Get started](docs/setup.md) · [Guide](docs/guide.md) · [Downloads](../../releases) · [Security](docs/security.md)

</div>

![A conversation beside its project files](docs/screenshots/session.png)

## Why Weft

On a loom, the warp stays in place while the weft passes between the
threads. Your machines and agents stay where they are. You move between
them from any device.

The same idea shapes how you work. A thread holds a question steady as
you move between discussion, research and practice. Ask why a test
fails on your phone. At your desk, follow a function to its definition,
send the relevant lines to an agent and review the fix. Save the
explanation in a note that the next thread can cite.

<p align="center">
  <img src="docs/screenshots/question.png" width="41%" alt="A question from the agent and a queued follow-up">
  <img src="docs/screenshots/diff.png" width="41%" alt="Reviewing a Git patch beside a conversation">
  <img src="docs/screenshots/phone.png" width="11.8%" alt="A session on a phone">
</p>

- **Explore a question.** Follow a selection or fork a promising approach
  or use `@` to link threads for shared reading and follow-ups across machines.
- **Work on a paired machine.** From a Mac thread, [run a command
  on Linux](docs/guide.md#work-on-another-machine) or start a thread there.
  Review the result and stop running work from your phone or desktop.

- **Build and review.** Work in a project or a Git worktree. Review a
  branch file by file and return to just the changes since your last pass.
- **Keep what you learn.** Keep text, code and images in a thread note.
  Reference the note in another thread or archive it with its images.
- **Pick up where you left off.** Insert a message, queue a follow-up
  or [wake one thread when another finishes](docs/guide.md#scheduled-wakes). Open the
  encrypted local copy while changes arrive in the background. Scroll up
  to fetch older pages from the machine.

## Where the data lives

![Clients and machines sync status with the Hub and exchange end-to-end encrypted messages through the relay](docs/design/architecture.png)

| Component | Responsibility |
| --- | --- |
| Client | Encrypts the local cache and backups. One trusted client signs device approvals and revocations. |
| Machine · `weftd` | Runs Claude Code, Codex or Antigravity with the chosen model provider. Stores project files, credentials, Weft threads, CLI history and attachments locally. |
| Cloudflare Worker | The Hub verifies device signatures and stores an encrypted index of projects, threads and status. The relay forwards messages and files without reading them. |

## Get started

1. **Deploy the Hub.** Follow the [setup guide](docs/setup.md#cloud-hub)
   with the source matching your release.
2. **Pair your first device.** Enter the Worker domain and accept the
   invitation on a device you plan to keep. It approves other devices.
3. **Connect a machine.** Invite it from the client, run `weftd` and
   compare the six digits. Sign in to a CLI or save a provider once.
   Open a thread and choose its harness, account and model.

Each approved client has extensive access to your machines. Review
[trust and backups](docs/security.md) before pairing. Store your recovery
key separately from the backup.
